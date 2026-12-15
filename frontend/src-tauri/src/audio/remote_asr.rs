//! Post-call retranscription on an OpenAI-compatible server (e.g. speaches /
//! faster-whisper on a LAN GPU box). Retranscription keeps its own VAD and
//! packing; each packed call becomes one multipart request here. No local
//! engine is loaded for this provider, and failures are reported, never
//! retried on a local model.

use crate::database::repositories::setting::{RemoteAsrConfig, SettingsRepository};
use crate::state::AppState;
use anyhow::{anyhow, Result};
use serde::Deserialize;
use std::time::Duration;

pub const DEFAULT_BASE_URL: &str = "http://192.168.0.15:8000";
pub const DEFAULT_MODEL: &str = "Systran/faster-whisper-large-v3";

const SAMPLE_RATE: u32 = 16_000;

/// Budget for the `prompt` field. Whisper reads at most 224 prompt tokens and
/// servers drop the *start* of a longer prompt (faster-whisper keeps the last
/// 223), so the prompt is cut here instead, front first. Measured with the
/// large-v3 tokenizer: Latin names/jargon ~2.7 chars/token, CJK ~0.6; counting
/// a non-ASCII char as 4 units keeps a full budget near ~190 tokens.
pub const MAX_PROMPT_UNITS: usize = 500;

/// Trims `text` to `MAX_PROMPT_UNITS`, ending at the last whole term
/// (`,` `;` or whitespace) when the budget is exceeded.
pub fn fit_prompt(text: &str) -> Option<String> {
    let text = text.trim();
    let mut units = 0;
    let cut = text.char_indices().find_map(|(index, c)| {
        units += if c.is_ascii() { 1 } else { 4 };
        (units > MAX_PROMPT_UNITS).then_some(index)
    });
    let is_separator = |c: char| c == ',' || c == ';' || c.is_whitespace();
    let fitted = match cut {
        None => text,
        Some(cut) if text[cut..].starts_with(is_separator) => &text[..cut],
        Some(cut) => &text[..text[..cut].rfind(is_separator).filter(|&i| i > 0).unwrap_or(cut)],
    };
    let fitted = fitted.trim_end_matches(is_separator);
    (!fitted.is_empty()).then(|| fitted.to_string())
}

/// The effective meeting/global vocabulary goes first: it is specific to this
/// call and must survive the cut; the saved settings prompt fills the rest.
fn request_prompt(vocabulary: Option<&str>, settings_prompt: Option<&str>) -> Option<String> {
    let joined = [vocabulary, settings_prompt]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    fit_prompt(&joined)
}

/// Trims whitespace and trailing `/` or `/v1`, so both `http://host:8000` and
/// `http://host:8000/v1/` address the same endpoints.
pub fn normalize_base_url(raw: &str) -> Result<String> {
    let mut url = raw.trim().trim_end_matches('/').to_string();
    if url.ends_with("/v1") {
        url.truncate(url.len() - 3);
        url = url.trim_end_matches('/').to_string();
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) || url.len() <= "https://".len() {
        return Err(anyhow!("Remote server URL must start with http:// or https://"));
    }
    Ok(url)
}

pub fn client() -> Result<reqwest::Client> {
    // A packed call holds at most ~28 s of audio; five minutes covers a cold
    // model load on the server.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| anyhow!("Could not create HTTP client: {}", e))
}

/// 16-bit PCM WAV, 16 kHz mono.
pub fn wav_16k_mono(samples: &[f32]) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for &sample in samples {
        wav.extend_from_slice(&((sample.clamp(-1.0, 1.0) * i16::MAX as f32) as i16).to_le_bytes());
    }
    wav
}

#[derive(Deserialize)]
struct VerboseJson {
    #[serde(default)]
    text: String,
    segments: Option<Vec<VerboseSegment>>,
}

#[derive(Deserialize)]
struct VerboseSegment {
    start: f64,
    end: f64,
    text: String,
}

/// Maps a `verbose_json` body to timed pieces in seconds, the shape
/// `WhisperEngine::transcribe_timed` returns. A body without segments counts
/// as one piece spanning the whole request.
pub(crate) fn parse_verbose_json(body: &str, duration_seconds: f64) -> Result<Vec<(f64, f64, String)>> {
    let parsed: VerboseJson = serde_json::from_str(body)
        .map_err(|e| anyhow!("Remote server returned an unexpected response ({}): {}", e, excerpt(body)))?;
    Ok(match parsed.segments {
        Some(segments) if !segments.is_empty() => segments
            .into_iter()
            .filter(|s| !s.text.trim().is_empty())
            .map(|s| (s.start, s.end, s.text.trim().to_string()))
            .collect(),
        _ if parsed.text.trim().is_empty() => Vec::new(),
        _ => vec![(0.0, duration_seconds, parsed.text.trim().to_string())],
    })
}

fn excerpt(body: &str) -> String {
    let trimmed = body.trim();
    match trimmed.char_indices().nth(300) {
        Some((cut, _)) => format!("{}…", &trimmed[..cut]),
        None => trimmed.to_string(),
    }
}

fn send_error(base_url: &str, error: reqwest::Error) -> anyhow::Error {
    if error.is_timeout() {
        anyhow!("Remote transcription server {} timed out: {}", base_url, error)
    } else {
        anyhow!("Remote transcription server {} is unreachable: {}", base_url, error)
    }
}

async fn read_success(base_url: &str, response: reqwest::Response) -> Result<String> {
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|e| anyhow!("Could not read the response from {}: {}", base_url, e))?;
    if !status.is_success() {
        return Err(anyhow!(
            "Remote transcription server {} returned HTTP {}: {}",
            base_url,
            status,
            excerpt(&body)
        ));
    }
    Ok(body)
}

/// Transcribes one packed call. `"auto-translate"` uses the translations
/// endpoint (English output), matching the local Whisper language contract;
/// `"auto"`/`None` lets the server detect the language. Temperature is pinned
/// to 0 (greedy/beam decoding without sampling fallback) for repeatable
/// post-call output.
pub async fn transcribe(
    client: &reqwest::Client,
    config: &RemoteAsrConfig,
    samples: &[f32],
    language: Option<&str>,
    vocabulary: Option<&str>,
) -> Result<Vec<(f64, f64, String)>> {
    let translate = language == Some("auto-translate");
    let url = format!(
        "{}/v1/audio/{}",
        config.base_url,
        if translate { "translations" } else { "transcriptions" }
    );
    let file = reqwest::multipart::Part::bytes(wav_16k_mono(samples))
        .file_name("audio.wav")
        .mime_str("audio/wav")?;
    let mut form = reqwest::multipart::Form::new()
        .part("file", file)
        .text("model", config.model.clone())
        .text("response_format", "verbose_json")
        .text("temperature", "0");
    if let Some(language) = language.filter(|l| !translate && !l.is_empty() && *l != "auto") {
        form = form.text("language", language.to_string());
    }
    if let Some(prompt) = request_prompt(vocabulary, config.prompt.as_deref()) {
        form = form.text("prompt", prompt);
    }
    let mut request = client.post(&url).multipart(form);
    if let Some(key) = config.api_key.as_deref() {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|e| send_error(&config.base_url, e))?;
    let body = read_success(&config.base_url, response).await?;
    parse_verbose_json(&body, samples.len() as f64 / SAMPLE_RATE as f64)
}

#[derive(Deserialize)]
struct ModelList {
    data: Vec<ModelEntry>,
}

#[derive(Deserialize)]
struct ModelEntry {
    id: String,
}

/// `GET {base}/v1/models`; returns the model ids the server offers.
pub async fn list_models(base_url: &str, api_key: Option<&str>) -> Result<Vec<String>> {
    let base_url = normalize_base_url(base_url)?;
    let mut request = client()?
        .get(format!("{}/v1/models", base_url))
        .timeout(Duration::from_secs(15));
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|e| send_error(&base_url, e))?;
    let body = read_success(&base_url, response).await?;
    let list: ModelList = serde_json::from_str(&body)
        .map_err(|e| anyhow!("{} did not return an OpenAI model list ({}): {}", base_url, e, excerpt(&body)))?;
    Ok(list.data.into_iter().map(|m| m.id).collect())
}

#[tauri::command]
pub async fn api_get_remote_asr_config(
    state: tauri::State<'_, AppState>,
) -> Result<RemoteAsrConfig, String> {
    SettingsRepository::get_remote_asr_config(state.db_manager.pool())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn api_save_remote_asr_config(
    state: tauri::State<'_, AppState>,
    base_url: String,
    model: String,
    api_key: Option<String>,
    prompt: Option<String>,
) -> Result<RemoteAsrConfig, String> {
    let model = model.trim();
    if model.is_empty() {
        return Err("A remote model id is required".to_string());
    }
    let config = RemoteAsrConfig {
        base_url: normalize_base_url(&base_url).map_err(|e| e.to_string())?,
        model: model.to_string(),
        api_key: api_key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty()),
        prompt: prompt.as_deref().and_then(fit_prompt),
    };
    SettingsRepository::save_remote_asr_config(state.db_manager.pool(), &config)
        .await
        .map_err(|e| e.to_string())?;
    Ok(config)
}

#[tauri::command]
pub async fn remote_asr_test_connection(
    base_url: String,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    list_models(&base_url, api_key.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_accepts_v1_and_trailing_slash() {
        assert_eq!(normalize_base_url(" http://10.0.0.2:8000/v1/ ").unwrap(), "http://10.0.0.2:8000");
        assert_eq!(normalize_base_url("https://asr.lan/").unwrap(), "https://asr.lan");
        assert!(normalize_base_url("192.168.0.15:8000").is_err());
        assert!(normalize_base_url("http://").is_err());
    }

    #[test]
    fn wav_header_describes_16k_mono_pcm() {
        let wav = wav_16k_mono(&[0.0, 1.0, -1.0, 2.0]);
        assert_eq!(wav.len(), 44 + 8);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u16::from_le_bytes(wav[22..24].try_into().unwrap()), 1);
        assert_eq!(i16::from_le_bytes(wav[46..48].try_into().unwrap()), i16::MAX);
        assert_eq!(i16::from_le_bytes(wav[50..52].try_into().unwrap()), i16::MAX, "clipped");
    }

    #[test]
    fn verbose_json_segments_become_timed_pieces() {
        let body = r#"{"text":"halo semua. oke","language":"id","duration":3.0,
            "segments":[{"id":0,"start":0.0,"end":1.4,"text":" halo semua."},
                        {"id":1,"start":1.4,"end":1.6,"text":"  "},
                        {"id":2,"start":1.6,"end":3.0,"text":" oke"}]}"#;
        assert_eq!(
            parse_verbose_json(body, 3.0).unwrap(),
            vec![(0.0, 1.4, "halo semua.".to_string()), (1.6, 3.0, "oke".to_string())]
        );
    }

    #[test]
    fn verbose_json_without_segments_spans_the_request() {
        assert_eq!(
            parse_verbose_json(r#"{"text":" hello "}"#, 2.5).unwrap(),
            vec![(0.0, 2.5, "hello".to_string())]
        );
        assert!(parse_verbose_json(r#"{"text":"","segments":[]}"#, 2.5).unwrap().is_empty());
        assert!(parse_verbose_json("<html>bad gateway</html>", 1.0).is_err());
    }

    /// Answers one HTTP request with `status`/`body` and returns the raw request.
    async fn serve_once(status: &'static str, body: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                let n = socket.read(&mut buf).await.unwrap();
                request.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&request).to_string();
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text[..head_end]
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if request.len() >= head_end + 4 + length {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let response = format!(
                "HTTP/1.1 {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                status,
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&request).to_string()
        });
        (base, handle)
    }

    fn config(base_url: String) -> RemoteAsrConfig {
        RemoteAsrConfig {
            base_url,
            model: DEFAULT_MODEL.to_string(),
            api_key: Some("secret".to_string()),
            prompt: Some("Akram, ProGBAT".to_string()),
        }
    }

    #[test]
    fn prompt_is_cut_at_a_whole_term_within_budget() {
        assert_eq!(fit_prompt("  Miteng, speaches  "), Some("Miteng, speaches".to_string()));
        assert_eq!(fit_prompt(" \n "), None);

        let terms = (0..200).map(|i| format!("term{i}")).collect::<Vec<_>>().join(", ");
        let fitted = fit_prompt(&terms).unwrap();
        assert!(fitted.len() <= MAX_PROMPT_UNITS, "{}", fitted.len());
        assert!(terms.starts_with(&fitted), "keeps the front");
        let last = fitted.rsplit(", ").next().unwrap();
        assert!(terms.split(", ").any(|t| t == last), "ends on a whole term: {last}");

        // A cut landing exactly on a separator keeps the term before it.
        let exact = format!("{}, tail", "a".repeat(MAX_PROMPT_UNITS));
        assert_eq!(fit_prompt(&exact).unwrap(), "a".repeat(MAX_PROMPT_UNITS));
        // One oversized term falls back to a character cut.
        assert_eq!(fit_prompt(&"b".repeat(MAX_PROMPT_UNITS + 50)).unwrap().len(), MAX_PROMPT_UNITS);
        // Non-ASCII counts 4 units per char (CJK tokenizes far denser).
        assert_eq!(fit_prompt(&"会".repeat(200)).unwrap().chars().count(), MAX_PROMPT_UNITS / 4);
    }

    #[test]
    fn meeting_vocabulary_precedes_settings_prompt_and_survives_the_cut() {
        assert_eq!(request_prompt(Some("Miteng"), Some("Akram")), Some("Miteng\nAkram".to_string()));
        assert_eq!(request_prompt(None, Some(" Akram ")), Some("Akram".to_string()));
        assert_eq!(request_prompt(Some(" "), None), None);
        let long_settings = "jargon ".repeat(200);
        let prompt = request_prompt(Some("Miteng, speaches"), Some(&long_settings)).unwrap();
        assert!(prompt.starts_with("Miteng, speaches\njargon"));
        assert!(prompt.len() <= MAX_PROMPT_UNITS);
    }

    #[tokio::test]
    async fn transcribe_posts_multipart_wav_and_maps_segments() {
        let (base, server) = serve_once(
            "200 OK",
            r#"{"text":"halo","segments":[{"start":0.2,"end":0.9,"text":" halo"}]}"#,
        )
        .await;
        let pieces = transcribe(&client().unwrap(), &config(base), &vec![0.1; 16_000], Some("id"), Some("Miteng"))
            .await
            .unwrap();
        assert_eq!(pieces, vec![(0.2, 0.9, "halo".to_string())]);

        let request = server.await.unwrap();
        let lower = request.to_ascii_lowercase();
        assert!(request.starts_with("POST /v1/audio/transcriptions "));
        assert!(lower.contains("authorization: bearer secret"));
        assert!(lower.contains("content-type: multipart/form-data"));
        assert!(request.contains(&format!("name=\"model\"\r\n\r\n{}", DEFAULT_MODEL)));
        assert!(request.contains("name=\"response_format\"\r\n\r\nverbose_json"));
        assert!(request.contains("name=\"language\"\r\n\r\nid"));
        assert!(request.contains("name=\"temperature\"\r\n\r\n0\r\n"));
        assert!(request.contains("name=\"prompt\"\r\n\r\nMiteng\nAkram, ProGBAT\r\n"));
        assert!(request.contains("filename=\"audio.wav\""));
        assert!(request.contains("RIFF"));
    }

    #[tokio::test]
    async fn auto_language_is_omitted_and_translate_uses_translations() {
        let (base, server) = serve_once("200 OK", r#"{"text":""}"#).await;
        let config = RemoteAsrConfig { prompt: None, ..config(base) };
        transcribe(&client().unwrap(), &config, &[0.0; 1600], Some("auto-translate"), None)
            .await
            .unwrap();
        let request = server.await.unwrap();
        assert!(request.starts_with("POST /v1/audio/translations "));
        assert!(!request.contains("name=\"language\""));
        assert!(!request.contains("name=\"prompt\""));
        assert!(request.contains("name=\"temperature\"\r\n\r\n0\r\n"));
    }

    #[tokio::test]
    async fn non_2xx_reports_status_and_body() {
        let (base, _server) = serve_once("503 Service Unavailable", r#"{"detail":"model loading"}"#).await;
        let error = transcribe(&client().unwrap(), &config(base), &[0.0; 1600], None, None)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("HTTP 503"), "{error}");
        assert!(error.contains("model loading"), "{error}");
    }

    #[tokio::test]
    async fn unreachable_server_is_reported() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let error = list_models(&base, None).await.unwrap_err().to_string();
        assert!(error.contains("is unreachable"), "{error}");
    }

    /// Real-server check, ignored by default: `REMOTE_ASR_URL=http://host:8000
    /// REMOTE_ASR_WAV=probe.wav [REMOTE_ASR_LANGUAGE=id] [REMOTE_ASR_PROMPT=...]
    /// cargo test --lib remote_asr -- --ignored --nocapture`.
    /// The WAV must be 16 kHz; its text is printed, not asserted.
    #[tokio::test]
    #[ignore]
    async fn real_server_transcribes_wav() {
        let base_url = normalize_base_url(&std::env::var("REMOTE_ASR_URL").unwrap()).unwrap();
        let wav = std::env::var("REMOTE_ASR_WAV").unwrap();
        let (samples, rate) = crate::diarization::dsp::read_wav(std::path::Path::new(&wav)).unwrap();
        assert_eq!(rate, SAMPLE_RATE);
        let models = list_models(&base_url, None).await.unwrap();
        println!("models: {models:?}");
        let language = std::env::var("REMOTE_ASR_LANGUAGE").unwrap_or_else(|_| "en".to_string());
        let config = RemoteAsrConfig {
            base_url,
            model: DEFAULT_MODEL.to_string(),
            api_key: None,
            prompt: std::env::var("REMOTE_ASR_PROMPT").ok(),
        };
        let pieces = transcribe(&client().unwrap(), &config, &samples, Some(&language), Some("Miteng"))
            .await
            .unwrap();
        println!("pieces: {pieces:?}");
        assert!(!pieces.is_empty());
    }

    #[tokio::test]
    async fn list_models_reads_ids() {
        let (base, server) = serve_once("200 OK", r#"{"object":"list","data":[{"id":"Systran/faster-whisper-large-v3"}]}"#).await;
        assert_eq!(list_models(&format!("{base}/v1/"), Some("k")).await.unwrap(), vec![DEFAULT_MODEL.to_string()]);
        assert!(server.await.unwrap().starts_with("GET /v1/models "));
    }
}
