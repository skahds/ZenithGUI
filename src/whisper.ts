import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platform";
import type { ChatMessage } from "./types";

export interface WhisperStatus {
  available: boolean;
  modelPath: string | null;
  modelName: string | null;
  note: string | null;
}

export async function getWhisperStatus(): Promise<WhisperStatus> {
  if (!isTauriRuntime()) {
    return {
      available: false,
      modelPath: null,
      modelName: null,
      note: "Local Whisper is only available in the desktop app.",
    };
  }
  return invoke<WhisperStatus>("get_whisper_status");
}

export async function transcribeAudio(
  wavBase64: string,
  initialPrompt?: string,
  preview = false
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Local Whisper is only available in the desktop app.");
  }
  return invoke<string>("transcribe_audio", {
    wavBase64,
    initialPrompt: initialPrompt?.trim() || null,
    preview,
  });
}

export function warmWhisper(): void {
  for (const preview of [true, false]) {
    // Transcription retries loading on demand and reports errors to the composer.
    void invoke("warm_whisper", { preview }).catch(() => {});
  }
}

const DEFAULT_GLOSSARY = ["ZenithGUI", "Tauri", "agy", "Claude Code", "TypeScript", "React", "Rust", "Codex"];

/**
 * Extracts high-signal technical vocabulary from recent chat messages and the
 * active project name to bias Whisper's `initial_prompt` decoder (<= ~150 tokens).
 */
export function buildWhisperContextPrompt(
  messages: ChatMessage[],
  projectName: string,
  currentDraft = "",
  filenames: string[] = []
): string {
  const seen = new Set<string>();
  const terms: string[] = [];

  const addTerm = (raw: string) => {
    const cleaned = raw
      .trim()
      .replace(/^[`'"(\[]+|[`'")\],.;:]+$/g, "");
    if (!cleaned || cleaned.length < 2 || cleaned.length > 48) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    terms.push(cleaned);
  };

  addTerm(projectName);
  for (const w of DEFAULT_GLOSSARY) addTerm(w);

  filenames.slice(0, 5).forEach(addTerm);

  // Pull from most recent messages first so the tight prompt budget stays relevant.
  const recent = [{ content: currentDraft }, ...messages.slice(-8).reverse()];
  const identifierRe =
    /`([^`\n]{2,48})`|\b[A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|rs|py|json|css|md|toml|bat|ps1|yaml|yml)\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z0-9]+_[a-z0-9_]+\b/g;

  for (const msg of recent) {
    const text = (msg.content || "").slice(-4000);
    identifierRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = identifierRe.exec(text)) !== null) {
      const candidate = (m[1] ?? m[0]).trim();
      // Skip multi-word code snippets inside backticks
      if (candidate.includes(" ")) continue;
      addTerm(candidate);
      if (terms.length >= 40) break;
    }
    if (terms.length >= 40) break;
  }

  const vocabSentence = terms.length > 0 ? `Context terms: ${terms.join(", ")}.` : "";
  const draftTail = currentDraft.trim().slice(-140);
  const combined = [vocabSentence, draftTail].filter(Boolean).join(" ");
  return combined.slice(0, 500);
}

function downsampleTo16kHz(samples: Float32Array, inputRate: number): Float32Array {
  const targetRate = 16000;
  if (inputRate === targetRate) return samples;
  const ratio = inputRate / targetRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += samples[j];
      count++;
    }
    out[i] = count > 0 ? sum / count : samples[start] ?? 0;
  }
  return out;
}

function encodeWavBase64(pcmFloat: Float32Array, sampleRate = 16000): string {
  const numSamples = pcmFloat.length;
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, pcmFloat[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];
  private sampleRate = 16000;
  private stopped = false;
  private lastSpeech = 0;
  private previewedSpeech = 0;
  private phraseStart = 0;

  // A lightweight energy gate only affects previews. Keep quiet speech in the final pass.
  takePreview(): string | null {
    if (this.lastSpeech <= this.previewedSpeech) return null;
    const block = this.chunks[0].length / this.sampleRate;
    const duration = (this.chunks.length - this.phraseStart) * block;
    if (duration < 0.75) return null;
    const wav = this.snapshotWavBase64(Math.min(5, duration));
    if (wav) this.previewedSpeech = this.lastSpeech;
    return wav;
  }

  async start(): Promise<void> {
    this.chunks = [];
    this.lastSpeech = this.previewedSpeech = this.phraseStart = 0;
    this.stopped = false;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.audioCtx = new AudioCtx();
    this.sampleRate = this.audioCtx.sampleRate;
    this.source = this.audioCtx.createMediaStreamSource(this.stream);
    this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);

    this.processor.onaudioprocess = (event) => {
      if (this.stopped) return;
      const input = event.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(input));
      let power = 0;
      for (const sample of input) power += sample * sample;
      if (power / input.length > 0.004 ** 2) {
        const blocksPerSecond = this.sampleRate / input.length;
        const gap = this.chunks.length - 1 - this.lastSpeech;
        if (gap > blocksPerSecond * 0.65) {
          this.phraseStart = Math.max(0, this.chunks.length - 1 - Math.ceil(blocksPerSecond * 0.3));
        }
        this.lastSpeech = this.chunks.length;
      }
    };

    this.source.connect(this.processor);
    this.processor.connect(this.audioCtx.destination);
  }

  getDurationSeconds(): number {
    let total = 0;
    for (const c of this.chunks) total += c.length;
    return total / (this.sampleRate || 16000);
  }

  snapshotWavBase64(maxSeconds?: number): string | null {
    if (this.chunks.length === 0) return null;
    const minSamples = this.sampleRate * 0.4;
    const maxSamples =
      maxSeconds && maxSeconds > 0
        ? Math.floor(this.sampleRate * maxSeconds)
        : Infinity;
    const stopSamples = Math.max(maxSamples, minSamples);

    // Collect chunks backwards from the tail so we only merge the last maxSeconds.
    const selected: Float32Array[] = [];
    let collected = 0;
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const chunk = this.chunks[i];
      selected.push(chunk);
      collected += chunk.length;
      if (collected >= stopSamples) break;
    }
    if (collected < minSamples) return null;

    selected.reverse();
    const merged = new Float32Array(collected);
    let offset = 0;
    for (const c of selected) {
      merged.set(c, offset);
      offset += c.length;
    }

    const slice =
      collected > maxSamples
        ? merged.subarray(collected - maxSamples)
        : merged;

    const downsampled = downsampleTo16kHz(slice, this.sampleRate);
    return encodeWavBase64(downsampled, 16000);
  }

  async stop(): Promise<string | null> {
    this.stopped = true;
    const wav = this.snapshotWavBase64();

    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {
        // ignore close errors
      }
      this.audioCtx = null;
    }
    this.chunks = [];
    return wav;
  }
}
