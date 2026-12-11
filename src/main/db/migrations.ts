/**
 * Forward-only schema migrations.
 *
 * Each entry runs exactly once, in order, inside a transaction, and the applied
 * version is recorded in `schema_version`. Never edit a shipped migration —
 * append a new one, otherwise installs that already ran the old version will
 * silently diverge from fresh ones.
 */

export interface Migration {
  version: number
  name: string
  sql: string
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: /* sql */ `
      CREATE TABLE recordings (
        id            TEXT PRIMARY KEY,
        title         TEXT    NOT NULL,
        created_at    INTEGER NOT NULL,
        duration_ms   INTEGER,
        source        TEXT    NOT NULL CHECK (source IN ('recorded', 'imported')),
        source_path   TEXT,
        status        TEXT    NOT NULL DEFAULT 'new',
        error         TEXT
      );

      CREATE INDEX idx_recordings_created_at ON recordings (created_at DESC);

      CREATE TABLE tracks (
        id           TEXT PRIMARY KEY,
        recording_id TEXT    NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
        kind         TEXT    NOT NULL CHECK (kind IN ('mic', 'system', 'mixed')),
        wav_path     TEXT    NOT NULL,
        duration_ms  INTEGER
      );

      CREATE INDEX idx_tracks_recording ON tracks (recording_id);

      -- cluster_id is the diarizer's output label, or -1 for the synthetic
      -- local-user speaker on the mic track. Unique per recording so a re-merge
      -- reuses the existing row and therefore preserves the user's rename.
      CREATE TABLE speakers (
        id           TEXT PRIMARY KEY,
        recording_id TEXT    NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
        cluster_id   INTEGER NOT NULL,
        display_name TEXT    NOT NULL,
        color        TEXT    NOT NULL,
        UNIQUE (recording_id, cluster_id)
      );

      CREATE TABLE utterances (
        id           TEXT PRIMARY KEY,
        recording_id TEXT    NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
        speaker_id   TEXT    REFERENCES speakers (id) ON DELETE SET NULL,
        start_ms     INTEGER NOT NULL,
        end_ms       INTEGER NOT NULL,
        text         TEXT    NOT NULL,
        edited       INTEGER NOT NULL DEFAULT 0
      );

      -- The editor always reads a recording's utterances in playback order.
      CREATE INDEX idx_utterances_playback ON utterances (recording_id, start_ms);

      CREATE TABLE words (
        id           TEXT PRIMARY KEY,
        utterance_id TEXT    NOT NULL REFERENCES utterances (id) ON DELETE CASCADE,
        start_ms     INTEGER NOT NULL,
        end_ms       INTEGER NOT NULL,
        text         TEXT    NOT NULL
      );

      CREATE INDEX idx_words_utterance ON words (utterance_id, start_ms);
    `
  },
  {
    version: 2,
    name: 'settings_and_transcription_meta',
    sql: /* sql */ `
      -- Simple key/value store. The app has a handful of preferences (chosen
      -- model, language) and a typed column per preference would mean a
      -- migration every time one is added.
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- Which model produced a transcript, so the UI can show it and a re-run
      -- with a better model is an informed choice rather than a guess.
      ALTER TABLE recordings ADD COLUMN model_id TEXT;
      ALTER TABLE recordings ADD COLUMN language TEXT;

      -- Average token probability for an utterance, surfaced as a confidence
      -- hint so low-quality passages can be flagged for review.
      ALTER TABLE utterances ADD COLUMN confidence REAL;
    `
  },
  {
    version: 3,
    name: 'screenshots',
    sql: /* sql */ `
      -- One row per image, not per snap: a snap on a two-monitor machine
      -- writes two rows sharing the same timestamp_ms.
      CREATE TABLE screenshots (
        id            TEXT    PRIMARY KEY,
        recording_id  TEXT    NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
        timestamp_ms  INTEGER NOT NULL,
        display_label TEXT    NOT NULL,
        file_name     TEXT    NOT NULL,
        created_at    INTEGER NOT NULL
      );

      CREATE INDEX idx_screenshots_recording ON screenshots (recording_id, timestamp_ms);
    `
  },
  {
    version: 4,
    name: 'voice_profiles',
    sql: /* sql */ `
      -- A saved sample of one person's voice, matched against future
      -- recordings by anchoring it ahead of the real audio in a diarization
      -- pass rather than by comparing embedding vectors directly.
      CREATE TABLE voice_profiles (
        id           TEXT    PRIMARY KEY,
        display_name TEXT    NOT NULL,
        sample_path  TEXT    NOT NULL,
        sample_ms    INTEGER NOT NULL,
        auto_match   INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL
      );

      ALTER TABLE speakers ADD COLUMN profile_id TEXT REFERENCES voice_profiles (id) ON DELETE SET NULL;

      -- Which track an utterance's audio actually came from, so enrolling a
      -- voice profile can pull clean samples for a speaker who was heard on
      -- more than one track.
      ALTER TABLE utterances ADD COLUMN track_id TEXT REFERENCES tracks (id) ON DELETE SET NULL;
    `
  },
  {
    version: 5,
    name: 'voice_profiles_auto_enroll',
    sql: /* sql */ `
      -- Enrollment and matching are both fully automatic now — a profile is
      -- no longer opted in or out one at a time.
      ALTER TABLE voice_profiles DROP COLUMN auto_match;

      -- Drives which profile gets evicted once the cap is reached: the one
      -- least recently recognised, not the one created longest ago.
      ALTER TABLE voice_profiles ADD COLUMN last_matched_at INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    version: 6,
    name: 'voice_profile_color',
    sql: /* sql */ `
      -- Nullable: a profile enrolled before this migration has no color of
      -- its own yet and falls back to picking one fresh, same as it always
      -- did, until it's matched again and gets one recorded.
      ALTER TABLE voice_profiles ADD COLUMN color TEXT;
    `
  },
  {
    version: 7,
    name: 'chunk_embeddings',
    sql: /* sql */ `
      -- Text chunks (a few consecutive utterances, or a long one split up —
      -- see services/chunking.ts) with an embedding vector for offline
      -- semantic search. Replaced wholesale per recording whenever its
      -- transcript is re-saved, the same way utterances themselves are, since
      -- utterance ids aren't stable across a re-transcription.
      CREATE TABLE chunk_embeddings (
        id           TEXT    PRIMARY KEY,
        recording_id TEXT    NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
        start_ms     INTEGER NOT NULL,
        end_ms       INTEGER NOT NULL,
        text         TEXT    NOT NULL,
        embedding    BLOB    NOT NULL,
        model_id     TEXT    NOT NULL,
        created_at   INTEGER NOT NULL
      );

      CREATE INDEX idx_chunk_embeddings_recording ON chunk_embeddings (recording_id);
    `
  },
  {
    version: 8,
    name: 'utterances_speaker_index',
    sql: /* sql */ `
      -- Speaker deletion/merge and voice-profile enrollment both filter
      -- utterances by speaker_id; without this they full-scan the table, and
      -- enrollment runs after every transcription, so the cost grows with the
      -- whole library rather than just the one recording.
      CREATE INDEX idx_utterances_speaker ON utterances (speaker_id);
    `
  },
  {
    version: 9,
    name: 'recording_cuts',
    sql: /* sql */ `
      -- Non-destructive trim regions, in the original file's own time —
      -- never touches the audio on disk. JSON rather than a join table:
      -- always read/written as a whole for one recording, never queried
      -- across recordings, same reasoning as the settings table above.
      -- NULL means no cuts; otherwise a JSON array of
      -- {"startMs": number, "endMs": number}, sorted and non-overlapping.
      ALTER TABLE recordings ADD COLUMN cuts TEXT;
    `
  },
  {
    version: 10,
    name: 'recording_markers',
    sql: /* sql */ `
      -- Labeled, colored jump-to points, in the original file's own time —
      -- same anchor cuts use. JSON for the same reason as cuts: a short,
      -- always-whole list per recording, never queried across recordings.
      -- NULL means no markers; otherwise a JSON array of
      -- {"id": string, "timeMs": number, "label": string, "color": string},
      -- sorted by timeMs.
      ALTER TABLE recordings ADD COLUMN markers TEXT;
    `
  },
  {
    version: 11,
    name: 'transcription',
    sql: /* sql */ `
      -- Independent of recordings.status (which is about the audio file, not
      -- the transcript): 'none' | 'queued' | 'transcribing' | 'ready' | 'failed'.
      ALTER TABLE recordings ADD COLUMN transcript_status TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE recordings ADD COLUMN transcript_error TEXT;
    `
  },
  {
    version: 12,
    name: 'transcript_preview',
    sql: /* sql */ `
      -- A short snippet of the transcript (first ~140 chars, word-boundary
      -- truncated), so the library list can show what a recording is about
      -- without a per-card fetch of its full utterances. Set once, when a
      -- transcription completes; left untouched by a later failed re-run.
      ALTER TABLE recordings ADD COLUMN transcript_preview TEXT;
    `
  },
  {
    version: 13,
    name: 'speaker_detection',
    sql: /* sql */ `
      -- Independent of transcript_status — speaker detection only ever runs
      -- against an existing transcript, on demand: 'none' | 'queued' |
      -- 'detecting' | 'ready' | 'failed'.
      ALTER TABLE recordings ADD COLUMN speaker_status TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE recordings ADD COLUMN speaker_error TEXT;
    `
  },
  {
    version: 14,
    name: 'word_probability',
    sql: /* sql */ `
      -- Needed to recompute an utterance's confidence after speaker
      -- detection regroups words by speaker turn instead of by pause —
      -- without this, a later (re-)run of detection would have no per-word
      -- confidence to average, only the coarser per-utterance figure the
      -- old grouping produced. NULL (a word persisted before this existed)
      -- reads as 1 — see db/transcript.ts.
      ALTER TABLE words ADD COLUMN probability REAL;
    `
  },
  {
    version: 15,
    name: 'transcript_revision',
    sql: /* sql */ `
      CREATE TABLE transcript_revisions (
        recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO transcript_revisions (recording_id, revision)
        SELECT id, 0 FROM recordings;
      CREATE TRIGGER transcript_revision_insert AFTER INSERT ON utterances BEGIN
        INSERT INTO transcript_revisions (recording_id, revision) VALUES (NEW.recording_id, 1)
        ON CONFLICT(recording_id) DO UPDATE SET revision = revision + 1;
      END;
      CREATE TRIGGER transcript_revision_update AFTER UPDATE ON utterances BEGIN
        UPDATE transcript_revisions SET revision = revision + 1 WHERE recording_id = NEW.recording_id;
      END;
      CREATE TRIGGER transcript_revision_delete AFTER DELETE ON utterances BEGIN
        UPDATE transcript_revisions SET revision = revision + 1 WHERE recording_id = OLD.recording_id;
      END;
    `
  },
  {
    version: 16,
    name: 'recording_notes',
    sql: /* sql */ `
      -- One row per recording: the saved summary and key points, so reopening
      -- a recording costs a read rather than another Ollama run. 'notes' holds
      -- validated JSON (summary + key points already resolved to time ranges);
      -- it is written only by services/notes.ts, never assembled in SQL.
      --
      -- source_revision is the transcript_revisions value the notes were
      -- generated from. Comparing it to the current revision is what marks
      -- notes stale after an edit or re-transcription, and what stops a late
      -- result from a cancelled job overwriting notes for a newer transcript.
      CREATE TABLE recording_notes (
        recording_id TEXT PRIMARY KEY REFERENCES recordings(id) ON DELETE CASCADE,
        notes TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_version INTEGER NOT NULL,
        source_revision INTEGER NOT NULL,
        generated_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ready',
        error TEXT
      );
    `
  }
]
