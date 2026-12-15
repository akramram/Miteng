-- OpenAI-compatible remote server for post-call retranscription.
ALTER TABLE transcript_settings ADD COLUMN remoteAsrBaseUrl TEXT;
ALTER TABLE transcript_settings ADD COLUMN remoteAsrModel TEXT;
ALTER TABLE transcript_settings ADD COLUMN remoteAsrApiKey TEXT;
