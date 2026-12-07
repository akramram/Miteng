use crate::database::repositories::{
    custom_provider::CustomProviderRepository,
    meeting::MeetingsRepository,
    meeting_series::{MeetingSeriesRepository, PreviousPart},
    setting::SettingsRepository,
    summary::SummaryProcessesRepository,
};
use crate::summary::llm_client::LLMProvider;
use crate::summary::language_detection::detect_summary_language;
use crate::summary::metadata::read_detected_summary_language_from_metadata;
use crate::summary::processor::{extract_meeting_name_from_markdown, generate_meeting_summary, language_name_from_code};
use crate::summary::templates::{self, Template};
use crate::ollama::metadata::ModelMetadataCache;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};
use once_cell::sync::Lazy;
use futures_util::StreamExt;

// Global cache for model metadata (5 minute TTL)
static METADATA_CACHE: Lazy<ModelMetadataCache> = Lazy::new(|| {
    ModelMetadataCache::new(Duration::from_secs(300))
});

#[derive(Clone)]
pub(crate) struct SummaryRunRegistration {
    id: uuid::Uuid,
    token: CancellationToken,
}

// Global registry for active summary runs (thread-safe)
static CANCELLATION_REGISTRY: Lazy<Arc<Mutex<HashMap<String, SummaryRunRegistration>>>> =
    Lazy::new(|| Arc::new(Mutex::new(HashMap::new())));

/// Longest previous-part summary passed as context; summaries are normally far shorter.
const PREVIOUS_PART_MAX_CHARS: usize = 12_000;

fn with_previous_part(custom_prompt: &str, part: &PreviousPart) -> String {
    let mut context = format!(
        "This meeting continues an earlier session, \"{}\". Summarize THIS transcript; \
         mention earlier points only where this session builds on, changes, or resolves them.",
        part.title
    );
    if let Some(summary) = &part.summary {
        let summary: String = summary.chars().take(PREVIOUS_PART_MAX_CHARS).collect();
        context.push_str("\n\n<previous_part_summary>\n");
        context.push_str(&summary);
        context.push_str("\n</previous_part_summary>");
    }
    if !custom_prompt.trim().is_empty() {
        context.push_str("\n\n");
        context.push_str(custom_prompt);
    }
    context
}

/// Strips the first `#` heading line; returns "" if no `#` is found.
fn strip_leading_title(markdown: &str) -> String {
    if let Some(hash_pos) = markdown.find('#') {
        let body_start = markdown[hash_pos..]
            .find('\n')
            .map_or(markdown.len(), |line_end| hash_pos + line_end);
        markdown[body_start..].trim_start().to_string()
    } else {
        String::new()
    }
}

/// Strips the leading H1 (`# Title\n...`) only when the markdown starts with one.
/// No-op on already-stripped values, values starting with `## Subheading`, or values
/// without any heading. Avoids the silent-empty-return case where `strip_leading_title`
/// returns "" for input lacking a leading `#`.
fn strip_title_if_present(markdown: &str) -> String {
    if markdown.trim_start().starts_with("# ") {
        strip_leading_title(markdown)
    } else {
        markdown.to_string()
    }
}

const ENGLISH_CACHE_FIELD: &str = "english_cache";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct SummaryCacheSource {
    transcript_fingerprint: String,
    custom_prompt_fingerprint: String,
    template_id: String,
    template_fingerprint: String,
    token_threshold: usize,
    model_provider: String,
    model_name: String,
    ollama_endpoint: Option<String>,
    custom_openai_endpoint: Option<String>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct EnglishSummaryCache {
    markdown: String,
    source: SummaryCacheSource,
    output_language: Option<String>,
}

fn stable_text_fingerprint(text: &str) -> String {
    const FNV_OFFSET: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x100000001b3;

    let mut hash = FNV_OFFSET;
    for byte in text.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{:016x}:{}", hash, text.len())
}

#[allow(clippy::too_many_arguments)]
fn build_summary_cache_source(
    text: &str,
    custom_prompt: &str,
    template_id: &str,
    template_fingerprint: &str,
    token_threshold: usize,
    model_provider: &str,
    model_name: &str,
    ollama_endpoint: Option<&str>,
    custom_openai_endpoint: Option<&str>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
) -> SummaryCacheSource {
    SummaryCacheSource {
        transcript_fingerprint: stable_text_fingerprint(text),
        custom_prompt_fingerprint: stable_text_fingerprint(custom_prompt),
        template_id: template_id.to_string(),
        template_fingerprint: template_fingerprint.to_string(),
        token_threshold,
        model_provider: model_provider.to_string(),
        model_name: model_name.to_string(),
        ollama_endpoint: ollama_endpoint.map(str::to_string),
        custom_openai_endpoint: custom_openai_endpoint.map(str::to_string),
        max_tokens,
        temperature,
        top_p,
    }
}

fn template_cache_fingerprint(template: &Template) -> String {
    let rendered_template = format!(
        "{}\n---SECTION-INSTRUCTIONS---\n{}",
        template.to_markdown_structure(),
        template.to_section_instructions()
    );
    stable_text_fingerprint(&rendered_template)
}

fn normalise_summary_language_for_cache(summary_language: Option<&str>) -> Option<String> {
    language_name_from_code(summary_language?.trim()).map(str::to_string)
}

fn build_summary_result_json(
    final_markdown: &str,
    english_markdown: &str,
    source: SummaryCacheSource,
    output_language: Option<&str>,
) -> serde_json::Value {
    serde_json::json!({
        "markdown": strip_title_if_present(final_markdown),
        ENGLISH_CACHE_FIELD: EnglishSummaryCache {
            markdown: english_markdown.to_string(),
            source,
            output_language: normalise_summary_language_for_cache(output_language),
        },
    })
}

/// Parses a `summary_processes.result` JSON blob and extracts a cached English
/// summary only when it was produced from exactly the same source inputs and
/// the user is switching to a different non-English target language.
fn extract_cached_english_markdown(
    raw: &str,
    expected_source: &SummaryCacheSource,
    requested_language: Option<&str>,
) -> Result<Option<String>, serde_json::Error> {
    let requested_language = match normalise_summary_language_for_cache(requested_language) {
        Some(language) if language != "English" => language,
        _ => return Ok(None),
    };

    let value: serde_json::Value = serde_json::from_str(raw)?;
    let Some(cache_value) = value.get(ENGLISH_CACHE_FIELD) else {
        return Ok(None);
    };

    let cache: EnglishSummaryCache = match serde_json::from_value(cache_value.clone()) {
        Ok(cache) => cache,
        Err(_) => return Ok(None),
    };

    if cache.source != *expected_source {
        return Ok(None);
    }

    if cache.output_language.as_deref() == Some(requested_language.as_str()) {
        return Ok(None);
    }

    let markdown = cache.markdown.trim();
    if markdown.is_empty() {
        Ok(None)
    } else {
        Ok(Some(cache.markdown))
    }
}

/// Per-topic results inside `summary_processes.result`, so one topic can be
/// regenerated without the others.
const CHAPTERS_FIELD: &str = "chapters";
const NO_TRANSCRIPT_IN_CHAPTER: &str = "_Nothing was transcribed in this part._";

/// One topic of a meeting, with its transcript as the frontend formats it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterText {
    pub id: String,
    pub title: String,
    pub start_seconds: f64,
    pub end_seconds: f64,
    pub text: String,
}

struct ChapterSummary<'a> {
    chapter: &'a ChapterText,
    markdown: String,
    english: String,
    source: SummaryCacheSource,
}

/// Everything one summary call needs besides the text and the prompt.
struct SummaryRun<'a> {
    client: &'a reqwest::Client,
    provider: &'a LLMProvider,
    model_name: &'a str,
    api_key: &'a str,
    template_id: &'a str,
    template: &'a Template,
    token_threshold: usize,
    ollama_endpoint: Option<&'a str>,
    custom_openai_endpoint: Option<&'a str>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
    app_data_dir: Option<&'a std::path::PathBuf>,
    claude_cli_path: Option<&'a str>,
    cancellation_token: &'a CancellationToken,
    summary_language: Option<&'a str>,
    detected_language: Option<&'a str>,
}

impl SummaryRun<'_> {
    async fn summarize(&self, text: &str, prompt: &str, cached_english: Option<&str>) -> Result<(String, String, i64), String> {
        generate_meeting_summary(
            self.client,
            self.provider,
            self.model_name,
            self.api_key,
            text,
            prompt,
            self.template_id,
            self.template,
            self.token_threshold,
            self.ollama_endpoint,
            self.custom_openai_endpoint,
            self.max_tokens,
            self.temperature,
            self.top_p,
            self.app_data_dir,
            self.claude_cli_path,
            Some(self.cancellation_token),
            self.summary_language,
            self.detected_language,
            cached_english,
        )
        .await
    }
}

/// "4:05", "1:02:03".
fn clock(seconds: f64) -> String {
    let total = seconds.max(0.0).round() as u64;
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

fn chapter_prompt(custom_prompt: &str, chapter: &ChapterText) -> String {
    let mut prompt = format!(
        "This transcript is one topic of a longer meeting: \"{}\" ({}–{}). Summarize only this part.",
        chapter.title,
        clock(chapter.start_seconds),
        clock(chapter.end_seconds)
    );
    if !custom_prompt.trim().is_empty() {
        prompt.push_str("\n\n");
        prompt.push_str(custom_prompt);
    }
    prompt
}

/// Moves every heading one level down (outside code blocks), so a topic's own
/// sections sit under the topic's heading.
fn demote_headings(markdown: &str) -> String {
    let mut in_fence = false;
    markdown
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                in_fence = !in_fence;
                return line.to_string();
            }
            let level = trimmed.chars().take_while(|c| *c == '#').count();
            let is_heading = (1..6).contains(&level) && trimmed[level..].starts_with(' ');
            if !in_fence && is_heading { format!("#{trimmed}") } else { line.to_string() }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// One `## Topic · 0:00–12:30` section per topic, in order.
fn compose_chapters<'a>(parts: impl Iterator<Item = (&'a ChapterText, &'a str)>) -> String {
    parts
        .map(|(chapter, markdown)| {
            format!(
                "## {} · {}–{}\n\n{}",
                chapter.title,
                clock(chapter.start_seconds),
                clock(chapter.end_seconds),
                demote_headings(markdown.trim())
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn chapter_result_json(part: ChapterSummary<'_>, output_language: Option<&str>) -> serde_json::Value {
    serde_json::json!({
        "id": part.chapter.id,
        "title": part.chapter.title,
        "startSeconds": part.chapter.start_seconds,
        "endSeconds": part.chapter.end_seconds,
        "markdown": part.markdown,
        ENGLISH_CACHE_FIELD: EnglishSummaryCache {
            markdown: part.english,
            source: part.source,
            output_language: normalise_summary_language_for_cache(output_language),
        },
    })
}

/// A topic's earlier summary, when it was written from the same text and
/// settings in the same language.
fn reusable_chapter(entry: &serde_json::Value, source: &SummaryCacheSource, language: Option<&str>) -> Option<(String, String)> {
    let cache: EnglishSummaryCache = serde_json::from_value(entry.get(ENGLISH_CACHE_FIELD)?.clone()).ok()?;
    if cache.source != *source || cache.output_language != normalise_summary_language_for_cache(language) {
        return None;
    }
    let markdown = entry.get("markdown")?.as_str()?.to_string();
    (!markdown.trim().is_empty()).then_some((markdown, cache.markdown))
}

/// Topics written at the same time. OpenAI and Claude accept a few parallel
/// requests on paid keys. Groq and OpenRouter free tiers answer parallel calls
/// with 429 and nothing here retries, so they stay sequential, as do local
/// models and the CLI, which would only compete for the same memory.
fn concurrent_topic_summaries(provider: &LLMProvider) -> usize {
    match provider {
        LLMProvider::OpenAI | LLMProvider::Claude => 3,
        LLMProvider::Groq | LLMProvider::OpenRouter | LLMProvider::Ollama | LLMProvider::BuiltInAI
        | LLMProvider::ClaudeCli | LLMProvider::CustomOpenAI => 1,
    }
}

/// Summary service - handles all summary generation logic
pub struct SummaryService;

struct SummaryRunGuard {
    meeting_id: String,
    registration: SummaryRunRegistration,
}

impl Drop for SummaryRunGuard {
    fn drop(&mut self) {
        SummaryService::cleanup_cancellation_token(&self.meeting_id, &self.registration);
    }
}

impl SummaryService {
    /// Reserves the meeting so overlapping summary runs cannot overwrite each other.
    pub(crate) fn try_register_cancellation_token(
        meeting_id: &str,
    ) -> Option<SummaryRunRegistration> {
        let registration = SummaryRunRegistration {
            id: uuid::Uuid::new_v4(),
            token: CancellationToken::new(),
        };
        if let Ok(mut registry) = CANCELLATION_REGISTRY.lock() {
            if registry.contains_key(meeting_id) {
                return None;
            }
            registry.insert(meeting_id.to_string(), registration.clone());
            info!("Registered cancellation token for meeting: {}", meeting_id);
            return Some(registration);
        }
        None
    }

    /// Cancels the summary generation for a meeting
    pub fn cancel_summary(meeting_id: &str) -> bool {
        if let Ok(registry) = CANCELLATION_REGISTRY.lock() {
            if let Some(registration) = registry.get(meeting_id) {
                info!("Cancelling summary generation for meeting: {}", meeting_id);
                registration.token.cancel();
                return true;
            }
        }
        warn!("No active summary generation found for meeting: {}", meeting_id);
        false
    }

    /// Cleans up the cancellation token after processing completes
    pub(crate) fn cleanup_cancellation_token(
        meeting_id: &str,
        registration: &SummaryRunRegistration,
    ) {
        if let Ok(mut registry) = CANCELLATION_REGISTRY.lock() {
            let owns_registration = registry
                .get(meeting_id)
                .is_some_and(|registered| registered.id == registration.id);
            if owns_registration {
                registry.remove(meeting_id);
                info!("Cleaned up cancellation token for meeting: {}", meeting_id);
            }
        }
    }

    async fn read_detected_summary_language(
        pool: &SqlitePool,
        meeting_id: &str,
    ) -> Option<String> {
        let meeting = match MeetingsRepository::get_meeting_metadata(pool, meeting_id).await {
            Ok(Some(meeting)) => meeting,
            Ok(None) => {
                warn!("Meeting not found while reading detected summary language: {}", meeting_id);
                return None;
            }
            Err(e) => {
                warn!(
                    "Failed to read meeting metadata for detected summary language (meeting_id={}): {}",
                    meeting_id, e
                );
                return None;
            }
        };

        let Some(folder_path) = meeting.folder_path.filter(|p| !p.trim().is_empty()) else {
            return None;
        };

        match read_detected_summary_language_from_metadata(Path::new(&folder_path)) {
            Ok(language) => language,
            Err(e) => {
                warn!(
                    "Failed to read detected summary language metadata for meeting_id={}: {}",
                    meeting_id, e
                );
                None
            }
        }
    }

    fn detect_summary_language_from_text(text: &str) -> Option<String> {
        let transcript_texts = [text.to_string()];
        let detection = detect_summary_language(&transcript_texts);
        match &detection.language {
            Some(language) => {
                info!("Detected transcript summary language for normalization: {}", language);
            }
            None => {
                info!(
                    "Transcript summary language unknown for normalization: {:?}",
                    detection.reason
                );
            }
        }
        detection.language
    }

    /// Processes transcript in the background and generates summary
    ///
    /// This function is designed to be spawned as an async task and does not block
    /// the main thread. It updates the database with progress and results.
    ///
    /// # Arguments
    /// * `_app` - Tauri app handle (for future use)
    /// * `pool` - SQLx connection pool
    /// * `meeting_id` - Unique identifier for the meeting
    /// * `text` - Full transcript text
    /// * `model_provider` - LLM provider name (e.g., "ollama", "openai")
    /// * `model_name` - Specific model (e.g., "gpt-4", "llama3.2:latest")
    /// * `custom_prompt` - Optional user-provided context
    /// * `template_id` - Template identifier (e.g., "daily_standup", "standard_meeting")
    pub(crate) async fn process_transcript_background<R: tauri::Runtime>(
        app: AppHandle<R>,
        pool: SqlitePool,
        meeting_id: String,
        process_id: String,
        registration: SummaryRunRegistration,
        text: String,
        model_provider: String,
        model_name: String,
        custom_prompt: String,
        template_id: String,
        summary_language: Option<String>,
        custom_provider_id: Option<String>,
        chapters: Vec<ChapterText>,
        regenerate_chapter_id: Option<String>,
        keep_unchanged_chapters: bool,
    ) {
        let _run_guard = SummaryRunGuard {
            meeting_id: meeting_id.clone(),
            registration: registration.clone(),
        };
        let cancellation_token = registration.token.clone();
        let start_time = Instant::now();
        info!(
            "Starting background processing for meeting_id: {}",
            meeting_id
        );

        // Push progress to the UI immediately (frontend also polls as fallback).
        let emit_progress = |stage: &str, message: &str, data: Option<serde_json::Value>| {
            let _ = app.emit(
                "summary-progress",
                serde_json::json!({
                    "meetingId": meeting_id,
                    "processId": process_id,
                    "stage": stage,
                    "message": message,
                    "data": data,
                }),
            );
        };
        emit_progress("preparing", "Preparing transcript…", None);

        // Parse provider
        let provider = match LLMProvider::from_str(&model_provider) {
            Ok(p) => p,
            Err(e) => {
                Self::update_process_failed(&pool, &meeting_id, &e).await;
                return;
            }
        };

        // Validate and setup api_key, Flexible for Ollama, BuiltInAI, ClaudeCli, and CustomOpenAI
        let api_key = if provider == LLMProvider::Ollama
            || provider == LLMProvider::BuiltInAI
            || provider == LLMProvider::ClaudeCli
            || provider == LLMProvider::CustomOpenAI
        {
            // These providers don't require API keys from the standard database column
            // (ClaudeCli delegates authentication to the signed-in Claude Code CLI)
            String::new()
        } else {
            match SettingsRepository::get_api_key(&pool, &model_provider).await {
                Ok(Some(key)) if !key.is_empty() => key,
                Ok(None) | Ok(Some(_)) => {
                    let err_msg = format!("API key not found for {}", &model_provider);
                    Self::update_process_failed(&pool, &meeting_id, &err_msg).await;
                    return;
                }
                Err(e) => {
                    let err_msg = format!("Failed to retrieve API key for {}: {}", &model_provider, e);
                    Self::update_process_failed(&pool, &meeting_id, &err_msg).await;
                    return;
                }
            }
        };

        // Get Ollama endpoint if provider is Ollama
        let ollama_endpoint = if provider == LLMProvider::Ollama {
            match SettingsRepository::get_model_config(&pool).await {
                Ok(Some(config)) => config.ollama_endpoint,
                Ok(None) => None,
                Err(e) => {
                    info!("Failed to retrieve Ollama endpoint: {}, using default", e);
                    None
                }
            }
        } else {
            None
        };

        // Get the explicit Claude Code CLI path if the user set one; None means
        // the backend discovers the executable itself.
        let claude_cli_path = if provider == LLMProvider::ClaudeCli {
            match SettingsRepository::get_claude_cli_path(&pool).await {
                Ok(path) => path,
                Err(e) => {
                    info!("Failed to read Claude Code CLI path: {}, using auto-discovery", e);
                    None
                }
            }
        } else {
            None
        };

        // Resolve the custom server: the one sent with the request, else the summary default
        let (custom_openai_endpoint, custom_openai_api_key, custom_openai_max_tokens, custom_openai_temperature, custom_openai_top_p) =
            if provider == LLMProvider::CustomOpenAI {
                let selected_id = match custom_provider_id.filter(|id| !id.trim().is_empty()) {
                    Some(id) => Some(id),
                    None => match SettingsRepository::get_model_config(&pool).await {
                        Ok(config) => config.and_then(|config| config.custom_provider_id),
                        Err(e) => {
                            let err_msg = format!("Failed to read the selected custom server: {}", e);
                            Self::update_process_failed(&pool, &meeting_id, &err_msg).await;
                            return;
                        }
                    },
                };
                match CustomProviderRepository::resolve(&pool, selected_id.as_deref()).await {
                    Ok(server) => {
                        info!("✓ Using custom server '{}': {}", server.name, server.endpoint);
                        (
                            Some(server.endpoint),
                            server.api_key,
                            server.max_tokens.map(|t| t as u32),
                            server.temperature,
                            server.top_p,
                        )
                    }
                    Err(err_msg) => {
                        Self::update_process_failed(&pool, &meeting_id, &err_msg).await;
                        return;
                    }
                }
            } else {
                (None, None, None, None, None)
            };

        // For CustomOpenAI, use its API key (if any) instead of the empty string
        let final_api_key = if provider == LLMProvider::CustomOpenAI {
            custom_openai_api_key.unwrap_or_default()
        } else {
            api_key
        };

        // Resolve the actual Claude budget BEFORE caching, including defaults.
        // A saved Claude preference must never change another provider's request.
        let final_max_tokens = if provider == LLMProvider::Claude {
            let configured = match SettingsRepository::get_summary_max_tokens(&pool).await {
                Ok(value) => value,
                Err(error) => {
                    Self::update_process_failed(&pool, &meeting_id, &format!("Could not read summary output limit: {error}")).await;
                    return;
                }
            };
            match super::llm_client::claude_max_tokens(&model_name, configured) {
                Ok(value) => Some(value),
                Err(error) => {
                    Self::update_process_failed(&pool, &meeting_id, &error).await;
                    return;
                }
            }
        } else if provider == LLMProvider::CustomOpenAI {
            custom_openai_max_tokens
        } else {
            None
        };

        // Dynamically fetch context size based on provider and model
        let token_threshold = if provider == LLMProvider::Ollama {
            match METADATA_CACHE.get_or_fetch(&model_name, ollama_endpoint.as_deref()).await {
                Ok(metadata) => {
                    // Reserve 300 tokens for prompt overhead
                    let optimal = metadata.context_size.saturating_sub(300);
                    info!(
                        "✓ Using dynamic context for {}: {} tokens (chunk size: {})",
                        model_name, metadata.context_size, optimal
                    );
                    optimal
                }
                Err(e) => {
                    warn!(
                        "Failed to fetch context for {}: {}. Using default 4000",
                        model_name, e
                    );
                    4000  // Fallback to safe default
                }
            }
        } else if provider == LLMProvider::BuiltInAI {
            // Get model's context size from registry
            use crate::summary::summary_engine::models;
            let model = models::get_model_by_name(&model_name)
                .ok_or_else(|| format!("Unknown model: {}", model_name));

            match model {
                Ok(model_def) => {
                    // Reserve 300 tokens for prompt overhead
                    let optimal = model_def.context_size.saturating_sub(300) as usize;
                    info!(
                        "✓ Using BuiltInAI context size: {} tokens (chunk size: {})",
                        model_def.context_size, optimal
                    );
                    optimal
                }
                Err(e) => {
                    warn!("{}, using default 2048", e);
                    1748  // 2048 - 300 for overhead
                }
            }
        } else {
            // Cloud providers (OpenAI, Claude, Groq, CustomOpenAI) handle large contexts automatically
            100000  // Effectively unlimited for single-pass processing
        };

        // Get install-local data directory for BuiltInAI provider (portable build)
        let app_data_dir = Some(crate::paths::install_data_root());

        if let Some(code) = &summary_language {
            info!("📝 Summary language preference: {}", code);
        }

        let detected_summary_language =
            Self::read_detected_summary_language(&pool, &meeting_id)
                .await
                .or_else(|| Self::detect_summary_language_from_text(&text));

        if let Some(code) = &detected_summary_language {
            info!("📝 Detected transcript summary language: {}", code);
        }

        let template = match templates::get_template(&template_id) {
            Ok(template) => template,
            Err(e) => {
                let err_msg = format!("Failed to load template '{}': {}", template_id, e);
                Self::update_process_failed(&pool, &meeting_id, &err_msg).await;
                return;
            }
        };
        let template_fingerprint = template_cache_fingerprint(&template);

        // A continuation is summarized with the previous part's summary as context.
        // It joins the user context, so the cache fingerprint covers it too.
        let custom_prompt = match MeetingSeriesRepository::previous_part(&pool, &meeting_id).await {
            Ok(Some(part)) => with_previous_part(&custom_prompt, &part),
            Ok(None) => custom_prompt,
            Err(e) => {
                warn!("Failed to load previous part for meeting_id={}: {}", meeting_id, e);
                custom_prompt
            }
        };

        let cache_source = build_summary_cache_source(
            &text,
            &custom_prompt,
            &template_id,
            &template_fingerprint,
            token_threshold,
            &model_provider,
            &model_name,
            ollama_endpoint.as_deref(),
            custom_openai_endpoint.as_deref(),
            final_max_tokens,
            custom_openai_temperature,
            custom_openai_top_p,
        );

        let cached_english = match SummaryProcessesRepository::get_summary_data(&pool, &meeting_id).await {
            Err(e) => {
                warn!(
                    "Failed to load prior summary row for cache lookup (meeting_id={}): {}. Falling back to full pass-1 generation.",
                    meeting_id, e
                );
                None
            }
            Ok(None) => None,
            Ok(Some(process)) => process.result.and_then(|raw| {
                match extract_cached_english_markdown(
                    &raw,
                    &cache_source,
                    summary_language.as_deref(),
                ) {
                    Ok(opt) => opt,
                    Err(e) => {
                        warn!(
                            "Cached summary result for meeting_id={} is not valid JSON ({}); ignoring cache.",
                            meeting_id, e
                        );
                        None
                    }
                }
            }),
        };

        emit_progress(
            "generating",
            &format!("Generating summary with {model_provider}/{model_name}…"),
            None,
        );

        let client = reqwest::Client::new();
        let run = SummaryRun {
            client: &client,
            provider: &provider,
            model_name: &model_name,
            api_key: &final_api_key,
            template_id: &template_id,
            template: &template,
            token_threshold,
            ollama_endpoint: ollama_endpoint.as_deref(),
            custom_openai_endpoint: custom_openai_endpoint.as_deref(),
            max_tokens: final_max_tokens,
            temperature: custom_openai_temperature,
            top_p: custom_openai_top_p,
            app_data_dir: app_data_dir.as_ref(),
            claude_cli_path: claude_cli_path.as_deref(),
            cancellation_token: &cancellation_token,
            summary_language: summary_language.as_deref(),
            detected_language: detected_summary_language.as_deref(),
        };
        let mut chapter_results: Option<Vec<serde_json::Value>> = None;
        let result = if chapters.is_empty() {
            run.summarize(&text, &custom_prompt, cached_english.as_deref()).await
        } else {
            let previous = SummaryProcessesRepository::get_summary_data(&pool, &meeting_id)
                .await
                .ok()
                .flatten()
                .and_then(|process| process.result)
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .and_then(|value| value.get(CHAPTERS_FIELD).and_then(|chapters| chapters.as_array().cloned()))
                .unwrap_or_default();
            let source_for = |chapter: &ChapterText| {
                build_summary_cache_source(
                    &chapter.text,
                    &chapter_prompt(&custom_prompt, chapter),
                    &template_id,
                    &template_fingerprint,
                    token_threshold,
                    &model_provider,
                    &model_name,
                    ollama_endpoint.as_deref(),
                    custom_openai_endpoint.as_deref(),
                    final_max_tokens,
                    custom_openai_temperature,
                    custom_openai_top_p,
                )
            };
            // A topic keeps its earlier summary when only another topic is being
            // written again, or when topics were edited and this one's text,
            // title, range and settings are unchanged.
            let mut done: Vec<Option<ChapterSummary>> = Vec::with_capacity(chapters.len());
            let mut pending = Vec::new();
            for (index, chapter) in chapters.iter().enumerate() {
                let source = source_for(chapter);
                let earlier = previous.iter().find(|entry| entry.get("id").and_then(|id| id.as_str()) == Some(chapter.id.as_str()));
                let may_reuse = keep_unchanged_chapters
                    || regenerate_chapter_id.as_deref().is_some_and(|only| only != chapter.id);
                let reuse = earlier
                    .filter(|_| may_reuse)
                    .and_then(|entry| reusable_chapter(entry, &source, summary_language.as_deref()));
                if let Some((markdown, english)) = reuse {
                    done.push(Some(ChapterSummary { chapter, markdown, english, source }));
                } else if chapter.text.trim().is_empty() {
                    let empty = NO_TRANSCRIPT_IN_CHAPTER.to_string();
                    done.push(Some(ChapterSummary { chapter, markdown: empty.clone(), english: empty, source }));
                } else {
                    let cached = earlier
                        .and_then(|entry| extract_cached_english_markdown(&entry.to_string(), &source, summary_language.as_deref()).ok().flatten());
                    pending.push((index, chapter, source, cached));
                    done.push(None);
                }
            }

            let total = pending.len();
            let finished = std::sync::atomic::AtomicUsize::new(0);
            // One failed topic fails the summary; topics not yet started skip
            // their (paid) call.
            let failed = std::sync::atomic::AtomicBool::new(false);
            let run = &run;
            let custom_prompt = &custom_prompt;
            let finished_ref = &finished;
            let failed_ref = &failed;
            let emit_progress = &emit_progress;
            // Collected first: a lazily mapped stream trips the Send check of
            // the spawned task (closure lifetimes are not general enough).
            let topic_runs: Vec<_> = pending
                .into_iter()
                .map(|(index, chapter, source, cached)| async move {
                    if failed_ref.load(std::sync::atomic::Ordering::SeqCst) {
                        return (index, chapter, source, Err("skipped after an earlier topic failed".to_string()));
                    }
                    let result = run.summarize(&chapter.text, &chapter_prompt(custom_prompt, chapter), cached.as_deref()).await;
                    if result.is_err() {
                        failed_ref.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    let count = finished_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    emit_progress(
                        "generating",
                        &format!("Summarized {count} of {total} topics…"),
                        None,
                    );
                    (index, chapter, source, result)
                })
                .collect();
            let written: Vec<_> = futures_util::stream::iter(topic_runs)
                .buffered(concurrent_topic_summaries(&provider))
                .collect()
                .await;

            let mut failure = None;
            let mut chunk_total = 0;
            for (index, chapter, source, result) in written {
                match result {
                    Ok((markdown, english, chunks)) => {
                        chunk_total += chunks;
                        done[index] = Some(ChapterSummary {
                            chapter,
                            markdown: strip_title_if_present(&markdown),
                            english: strip_title_if_present(&english),
                            source,
                        });
                    }
                    Err(error) => {
                        failure.get_or_insert(format!("Topic \"{}\": {error}", chapter.title));
                    }
                }
            }
            match failure {
                Some(error) => Err(error),
                None => {
                    let done: Vec<ChapterSummary> = done.into_iter().flatten().collect();
                    let markdown = compose_chapters(done.iter().map(|part| (part.chapter, part.markdown.as_str())));
                    let english = compose_chapters(done.iter().map(|part| (part.chapter, part.english.as_str())));
                    chapter_results = Some(
                        done.into_iter()
                            .map(|part| chapter_result_json(part, summary_language.as_deref()))
                            .collect(),
                    );
                    Ok((markdown, english, chunk_total))
                }
            }
        };

        let duration = start_time.elapsed().as_secs_f64();

        match result {
            Ok((final_markdown, english_markdown, num_chunks)) => {
                if cancellation_token.is_cancelled() {
                    info!("Discarding completed summary after cancellation for meeting_id: {}", meeting_id);
                    if let Err(db_err) = SummaryProcessesRepository::update_process_cancelled(&pool, &meeting_id).await {
                        error!("Failed to update DB status to cancelled for {}: {}", meeting_id, db_err);
                    }
                    emit_progress("cancelled", "Summary generation cancelled", None);
                    return;
                }
                info!(
                    "✓ Successfully processed {} chunks for meeting_id: {}. Duration: {:.2}s",
                    num_chunks, meeting_id, duration
                );
                info!("Final markdown generated ({} chars)", final_markdown.len());

                let mut result_json = build_summary_result_json(
                    &final_markdown,
                    &english_markdown,
                    cache_source,
                    summary_language.as_deref(),
                );
                if let Some(entries) = chapter_results {
                    result_json[CHAPTERS_FIELD] = serde_json::Value::Array(entries);
                }

                // Update database with completed status
                match SummaryProcessesRepository::update_process_completed(
                    &pool,
                    &meeting_id,
                    result_json.clone(),
                    &template_id,
                    num_chunks,
                    duration,
                )
                .await
                {
                    Err(e) => {
                        error!(
                            "Failed to save completed process for {}: {}",
                            meeting_id, e
                        );
                        emit_progress("error", &format!("Failed to save summary: {e}"), None);
                    }
                    Ok(false) => info!(
                        "Discarded completed summary because process is no longer pending: {}",
                        meeting_id
                    ),
                    Ok(true) => {
                        // Commit the generated name before completion is emitted:
                        // the UI refetches both the meeting and sidebar on that event.
                        // A meeting split into topics keeps its title: the first topic's would not fit.
                        let generated_title = if chapters.is_empty() { extract_meeting_name_from_markdown(&final_markdown) } else { None };
                        if let Some(title) = generated_title {
                            if let Err(error) = MeetingsRepository::update_generated_meeting_title(
                                &pool, &meeting_id, &title,
                            ).await {
                                error!("Summary saved, but generated title update failed for {}: {}", meeting_id, error);
                            }
                        }
                        info!(
                            "Summary saved successfully for meeting_id: {}",
                            meeting_id
                        );
                        emit_progress("completed", "Summary ready", Some(result_json));
                    }
                }
            }
            Err(e) => {
                // Check if error is due to cancellation
                if e.contains("cancelled") {
                    info!("Summary generation was cancelled for meeting_id: {}", meeting_id);
                    if let Err(db_err) = SummaryProcessesRepository::update_process_cancelled(&pool, &meeting_id).await {
                        error!("Failed to update DB status to cancelled for {}: {}", meeting_id, db_err);
                    }
                    emit_progress("cancelled", "Summary generation cancelled", None);
                } else {
                    Self::update_process_failed(&pool, &meeting_id, &e).await;
                    emit_progress("error", &e, None);
                }
            }
        }
    }

    /// Updates the summary process status to failed with error message
    ///
    /// # Arguments
    /// * `pool` - SQLx connection pool
    /// * `meeting_id` - Meeting identifier
    /// * `error_msg` - Error message to store
    async fn update_process_failed(pool: &SqlitePool, meeting_id: &str, error_msg: &str) {
        error!(
            "Processing failed for meeting_id {}: {}",
            meeting_id, error_msg
        );
        if let Err(e) =
            SummaryProcessesRepository::update_process_failed(pool, meeting_id, error_msg).await
        {
            error!(
                "Failed to update DB status to failed for {}: {}",
                meeting_id, e
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chapter(id: &str, title: &str, start: f64, end: f64, text: &str) -> ChapterText {
        ChapterText { id: id.into(), title: title.into(), start_seconds: start, end_seconds: end, text: text.into() }
    }

    #[test]
    fn topics_compose_under_their_own_headings() {
        let budget = chapter("a", "Budget", 0.0, 750.0, "");
        let hiring = chapter("b", "Hiring", 3_725.0, 4_000.0, "");
        let composed = compose_chapters(
            [
                (&budget, "## Decisions\n- Cut travel\n\n```\n# not a heading\n```"),
                (&hiring, "###### Deepest\n**Owners**: Ana"),
            ]
            .into_iter(),
        );
        assert_eq!(
            composed,
            "## Budget · 0:00–12:30\n\n### Decisions\n- Cut travel\n\n```\n# not a heading\n```\n\n\
             ## Hiring · 1:02:05–1:06:40\n\n###### Deepest\n**Owners**: Ana"
        );
    }

    #[test]
    fn a_topic_is_reused_only_with_the_same_source_and_language() {
        let source = sample_cache_source();
        let topic = chapter("a", "Budget", 0.0, 60.0, "text");
        let entry = chapter_result_json(
            ChapterSummary { chapter: &topic, markdown: "Ringkasan".into(), english: "Summary".into(), source: source.clone() },
            Some("id"),
        );
        assert_eq!(reusable_chapter(&entry, &source, Some("id")), Some(("Ringkasan".into(), "Summary".into())));
        assert_eq!(reusable_chapter(&entry, &source, Some("en")), None, "another language is a translation, not a reuse");
        let mut changed = source.clone();
        changed.transcript_fingerprint = stable_text_fingerprint("different text");
        assert_eq!(reusable_chapter(&entry, &changed, Some("id")), None);
        // A language switch still finds the English draft for translation.
        assert_eq!(
            extract_cached_english_markdown(&entry.to_string(), &source, Some("de")).unwrap(),
            Some("Summary".into())
        );
    }

    #[test]
    fn summary_registration_rejects_overlap_and_cleans_up_its_own_token() {
        let meeting_id = format!("meeting-{}", uuid::Uuid::new_v4());
        let registration = SummaryService::try_register_cancellation_token(&meeting_id).unwrap();
        assert!(SummaryService::try_register_cancellation_token(&meeting_id).is_none());

        let unrelated_meeting_id = format!("meeting-{}", uuid::Uuid::new_v4());
        let unrelated =
            SummaryService::try_register_cancellation_token(&unrelated_meeting_id).unwrap();
        SummaryService::cleanup_cancellation_token(&meeting_id, &unrelated);
        assert!(SummaryService::try_register_cancellation_token(&meeting_id).is_none());

        SummaryService::cleanup_cancellation_token(&meeting_id, &registration);
        let replacement = SummaryService::try_register_cancellation_token(&meeting_id).unwrap();
        SummaryService::cleanup_cancellation_token(&meeting_id, &replacement);
        SummaryService::cleanup_cancellation_token(&unrelated_meeting_id, &unrelated);
    }

    #[test]
    fn test_strip_leading_title_with_body() {
        let input = "# Meeting Title\nThis is the body.\nMore content.";
        let result = strip_leading_title(input);
        assert_eq!(result, "This is the body.\nMore content.");
    }

    #[test]
    fn test_strip_leading_title_only() {
        let input = "# Meeting Title";
        let result = strip_leading_title(input);
        assert_eq!(result, "");
    }

    #[test]
    fn test_strip_leading_title_no_heading() {
        let input = "No heading here.\nJust body.";
        let result = strip_leading_title(input);
        assert_eq!(result, "");
    }

    #[test]
    fn test_strip_leading_title_multiline_body() {
        let input = "# Title\n## Subheading\nParagraph 1\n\nParagraph 2";
        let result = strip_leading_title(input);
        assert_eq!(result, "## Subheading\nParagraph 1\n\nParagraph 2");
    }

    #[test]
    fn test_strip_leading_title_empty_after_heading() {
        let input = "# Title\n";
        let result = strip_leading_title(input);
        assert_eq!(result, "");
    }

    #[test]
    fn test_strip_leading_title_whitespace_after_heading() {
        let input = "# Title\n   \n Body with leading spaces";
        let result = strip_leading_title(input);
        assert_eq!(result, "Body with leading spaces");
    }

    #[test]
    fn test_strip_title_if_present_preserves_already_stripped() {
        assert_eq!(strip_title_if_present("## Action Items\nfoo"), "## Action Items\nfoo");
    }

    #[test]
    fn test_strip_title_if_present_strips_leading_h1() {
        assert_eq!(strip_title_if_present("# Meeting Title\n## Action Items\nfoo"), "## Action Items\nfoo");
    }

    #[test]
    fn test_strip_title_if_present_no_heading_preserved() {
        // Distinct from strip_leading_title which returns "" — this preserves input.
        assert_eq!(strip_title_if_present("Just body text"), "Just body text");
    }

    #[test]
    fn test_strip_title_if_present_hash_no_space_preserved() {
        // `#NoSpace` is not a markdown H1 — preserve.
        assert_eq!(strip_title_if_present("#NoSpace\nbody"), "#NoSpace\nbody");
    }

    #[test]
    fn test_strip_title_if_present_mid_document_h1_preserved() {
        // Only a leading H1 is the template's title line; one after body
        // content is part of the notes.
        let input = "Some paragraph\n\n# H1 on line 3\n## Section\nbody";
        assert_eq!(strip_title_if_present(input), input);
    }

    #[test]
    fn test_strip_title_if_present_leading_whitespace_h1_stripped() {
        assert_eq!(
            strip_title_if_present("  # Title\n## Section\nbody"),
            "## Section\nbody"
        );
    }

    fn sample_cache_source() -> SummaryCacheSource {
        let template_fingerprint = stable_text_fingerprint("standard template prompt");
        build_summary_cache_source(
            "transcript body",
            "custom prompt",
            "standard_meeting",
            &template_fingerprint,
            3700,
            "ollama",
            "gemma3:1b",
            Some("http://localhost:11434"),
            None,
            None,
            None,
            None,
        )
    }

    fn test_template(section_title: &str) -> Template {
        Template {
            name: "Test".to_string(),
            description: "Test template".to_string(),
            sections: vec![crate::summary::templates::TemplateSection {
                title: section_title.to_string(),
                instruction: "Summarize this section".to_string(),
                format: "paragraph".to_string(),
                item_format: None,
                example_item_format: None,
            }],
        }
    }

    #[test]
    fn test_template_cache_fingerprint_changes_with_rendered_template() {
        assert_ne!(
            template_cache_fingerprint(&test_template("Summary")),
            template_cache_fingerprint(&test_template("Decisions"))
        );
    }

    #[test]
    fn test_legacy_english_markdown_field_is_cache_miss() {
        let raw = serde_json::json!({
            "markdown": "translated",
            "english_markdown": "# Old English\nBody"
        })
        .to_string();

        assert_eq!(
            extract_cached_english_markdown(&raw, &sample_cache_source(), Some("de")).unwrap(),
            None
        );
    }

    #[test]
    fn test_matching_source_changed_translation_target_reuses_cache() {
        let source = sample_cache_source();
        let raw = build_summary_result_json(
            "# Reunion\n## Points\nBonjour",
            "# Meeting\n## Points\nHello",
            source.clone(),
            Some("fr"),
        )
        .to_string();

        assert_eq!(
            extract_cached_english_markdown(&raw, &source, Some("de")).unwrap(),
            Some("# Meeting\n## Points\nHello".to_string())
        );
    }

    #[test]
    fn test_same_language_regeneration_rejects_cache() {
        let source = sample_cache_source();
        let raw = build_summary_result_json(
            "# Reunion\n## Points\nBonjour",
            "# Meeting\n## Points\nHello",
            source.clone(),
            Some("fr"),
        )
        .to_string();

        assert_eq!(
            extract_cached_english_markdown(&raw, &source, Some("fr")).unwrap(),
            None
        );
    }

    #[test]
    fn test_changed_summary_inputs_reject_cache() {
        let source = sample_cache_source();
        let template_fingerprint = source.template_fingerprint.clone();
        let raw = build_summary_result_json(
            "# Reunion\n## Points\nBonjour",
            "# Meeting\n## Points\nHello",
            source,
            Some("fr"),
        )
        .to_string();

        let changed_sources = [
            build_summary_cache_source(
                "changed transcript",
                "custom prompt",
                "standard_meeting",
                &template_fingerprint,
                3700,
                "ollama",
                "gemma3:1b",
                Some("http://localhost:11434"),
                None,
                None,
                None,
                None,
            ),
            build_summary_cache_source(
                "transcript body",
                "changed prompt",
                "standard_meeting",
                &template_fingerprint,
                3700,
                "ollama",
                "gemma3:1b",
                Some("http://localhost:11434"),
                None,
                None,
                None,
                None,
            ),
            build_summary_cache_source(
                "transcript body",
                "custom prompt",
                "daily_standup",
                &template_fingerprint,
                3700,
                "ollama",
                "gemma3:1b",
                Some("http://localhost:11434"),
                None,
                None,
                None,
                None,
            ),
            build_summary_cache_source(
                "transcript body",
                "custom prompt",
                "standard_meeting",
                &template_fingerprint,
                3700,
                "openai",
                "gemma3:1b",
                Some("http://localhost:11434"),
                None,
                None,
                None,
                None,
            ),
            build_summary_cache_source(
                "transcript body",
                "custom prompt",
                "standard_meeting",
                &template_fingerprint,
                3700,
                "ollama",
                "qwen2.5:3b",
                Some("http://localhost:11434"),
                None,
                None,
                None,
                None,
            ),
            build_summary_cache_source(
                "transcript body",
                "custom prompt",
                "standard_meeting",
                &template_fingerprint,
                3700,
                "ollama",
                "gemma3:1b",
                Some("http://localhost:11500"),
                None,
                None,
                None,
                None,
            ),
            build_summary_cache_source(
                "transcript body",
                "custom prompt",
                "standard_meeting",
                &template_fingerprint,
                3700,
                "ollama",
                "gemma3:1b",
                Some("http://localhost:11434"),
                Some("https://custom.example/v1"),
                Some(2048),
                Some(0.2),
                Some(0.9),
            ),
        ];

        for changed_source in changed_sources {
            assert_eq!(
                extract_cached_english_markdown(&raw, &changed_source, Some("de")).unwrap(),
                None
            );
        }
    }

    #[test]
    fn test_changed_template_content_rejects_cache() {
        let source = sample_cache_source();
        let raw = build_summary_result_json(
            "# Reunion\n## Points\nBonjour",
            "# Meeting\n## Points\nHello",
            source.clone(),
            Some("fr"),
        )
        .to_string();

        let changed_template = SummaryCacheSource {
            template_fingerprint: stable_text_fingerprint("changed template prompt"),
            ..source
        };

        assert_eq!(
            extract_cached_english_markdown(&raw, &changed_template, Some("de")).unwrap(),
            None
        );
    }

    #[test]
    fn test_changed_token_threshold_rejects_cache() {
        let source = sample_cache_source();
        let raw = build_summary_result_json(
            "# Reunion\n## Points\nBonjour",
            "# Meeting\n## Points\nHello",
            source.clone(),
            Some("fr"),
        )
        .to_string();

        let changed_threshold = SummaryCacheSource {
            token_threshold: 8192,
            ..source
        };

        assert_eq!(
            extract_cached_english_markdown(&raw, &changed_threshold, Some("de")).unwrap(),
            None
        );
    }

    #[test]
    fn test_result_json_strips_display_markdown_but_keeps_cache_title() {
        let result = build_summary_result_json(
            "# Translated Title\n## Decisions\nDone",
            "# English Title\n## Decisions\nDone",
            sample_cache_source(),
            Some("fr"),
        );

        assert_eq!(result["markdown"], "## Decisions\nDone");
        assert_eq!(
            result["english_cache"]["markdown"],
            "# English Title\n## Decisions\nDone"
        );
    }

    #[test]
    fn test_extract_cached_english_from_malformed_json_errors() {
        let raw = r#"{ not valid json"#;
        assert!(extract_cached_english_markdown(raw, &sample_cache_source(), Some("de")).is_err());
    }
}
