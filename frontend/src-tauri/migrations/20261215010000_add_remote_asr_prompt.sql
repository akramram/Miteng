-- Vocabulary prompt (names, jargon) sent as `prompt` to the remote ASR server.
ALTER TABLE transcript_settings ADD COLUMN remoteAsrPrompt TEXT;
