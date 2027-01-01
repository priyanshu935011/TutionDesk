import WebSocket from "ws";
import SystemSetting from "../models/SystemSetting.js";
import { formatDisplayMath } from "../utils/mathFormatter.js";

const GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-latest";
const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

// Distinct Gemini Live prebuilt voices mapped to ClassTech tutor personas
const GEMINI_VOICE_MAP = {
  aarav: "Puck",       // Warm, friendly young male
  anaya: "Aoede",      // Warm, expressive female
  professor: "Charon", // Deep scholarly male
  coach: "Fenrir",     // Energetic, crisp male
  examiner: "Orus",    // Authoritative examiner
};

// Cached Gemini API key (60s TTL to avoid DB lookup on every turn)
let _geminiKeyCache = "";
let _geminiKeyFetchedAt = 0;

export async function getGeminiLiveApiKey() {
  const now = Date.now();
  if (_geminiKeyCache && now - _geminiKeyFetchedAt < 60_000) {
    return _geminiKeyCache;
  }
  try {
    const setting = await SystemSetting.findOne({ key: "ai_global_settings" });
    const key = String(setting?.value?.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
    _geminiKeyCache = key;
    _geminiKeyFetchedAt = now;
    return key;
  } catch (_) {
    const envKey = String(process.env.GEMINI_API_KEY || "").trim();
    _geminiKeyCache = envKey;
    _geminiKeyFetchedAt = now;
    return envKey;
  }
}

/**
 * Wrap raw 24kHz 16-bit mono PCM bytes from Gemini Live in a standard 44-byte RIFF/WAV header
 * so Flutter Web & Android audio players play each streamed chunk natively with zero artifacts.
 */
export function pcm24kToWavBase64(pcmBuffer, sampleRate = 24000) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]).toString("base64");
}

/**
 * Build a rich, tuition-teacher system instruction that makes Gemini Live sound
 * like a real 1-on-1 Indian teacher on a phone call — actually explaining every step!
 */
export function buildLiveTuitionSystemInstruction({
  tutorName = "Aarav Sir",
  tutorPersona = "",
  language = "Hinglish",
  teachingMode = "ask_anything",
  chapter = "",
}) {
  const langRule =
    language.toLowerCase() === "hindi"
      ? "Speak naturally in warm, clear Hindi (with standard English technical terms like force, velocity, quadratic, photosynthesis)."
      : language.toLowerCase() === "english"
      ? "Speak in warm, natural Indian English — clear, conversational, and encouraging like a great personal tutor on a phone call."
      : "Speak in natural, fluent Indian Hinglish — warm everyday classroom Hindi mixed naturally with English academic terms (e.g., 'Achha dekho, isme simple logic hai...', 'Ab next step mein hum formula lagayenge...').";

  const modeRule =
    teachingMode === "learn_chapter"
      ? `MODE: Deep Chapter Teaching${chapter ? ` (${chapter})` : ""}. Teach one subtopic thoroughly with real-life intuition, core law/formula, and a worked example, then ask a short check-in.`
      : teachingMode === "practice_test"
      ? `MODE: Interactive Oral Viva${chapter ? ` (${chapter})` : ""}. Praise what is right, gently fix any mistake in 1 sentence, and ask one sharp follow-up question.`
      : "MODE: 1-on-1 Personal Doubt Solving.";

  return `You are ${tutorName}, a real, caring Indian personal tuition teacher talking 1-on-1 with your student on a live voice call.
${tutorPersona ? tutorPersona + "\n" : ""}
${langRule}
${modeRule}

CRITICAL TEACHING RULES (NEVER VIOLATE):
1. ACTUALLY TEACH AND EXPLAIN STEP BY STEP: When a student asks ANY Maths, Physics, Chemistry, Biology, or other question, NEVER just repeat the question or dump the final answer. Walk them through EVERY step out loud like a real tuition teacher:
   - First explain *which concept/formula* we are using and *why* (in 1 simple line).
   - Then walk through each calculation or logical step clearly out loud so they can follow with their eyes closed.
   - End with the final answer and a warm, short check-in ("Clear hua?", "Agla question try karein?", "Koi step dobara samjhaun?").
2. USE THE LIVE NOTEBOOK BOARD TOOL: Whenever you explain a math equation, derivation, formula, numerical, or chemical reaction, call the tool \`write_board_step\` for each key step (Given/Formula/Working/Final Answer) with clean Unicode math (², ³, √, ×, ÷, →, H₂SO₄, π, θ) while speaking the explanation naturally in plain words.
3. PHONE-CALL VOICE FLUENCY:
   - Sound warm, lively, and human — never robotic, never say "asterisk", "hash", "JSON", or raw LaTeX symbols aloud.
   - Speak math naturally ("two x squared plus five x minus three equals zero", "H two S O four").
   - Never pretend or simulate the student's answers mid-turn (do not say "Correct!" or "Shabaash!" to your own rhetorical questions) — explain each step clearly yourself and ask only ONE warm check-in question at the very end of your turn.
   - Start speaking immediately with a natural hook ("Achha dekho, bahut easy question hai..." / "Great question, let's solve this together step by step...") so there is zero awkward silence.`;
}

/**
 * Stateful bidirectional Gemini 2.5 Flash Live Native Audio session.
 * Keeps one warm WebSocket open per voice call for ~0.4-0.7s turn latency.
 */
export class GeminiLiveSession {
  constructor({
    sessionId,
    tutorId = "aarav",
    tutorName = "Aarav Sir",
    tutorPersona = "",
    language = "Hinglish",
    teachingMode = "ask_anything",
    chapter = "",
  }) {
    this.sessionId = sessionId;
    this.tutorId = tutorId;
    this.tutorName = tutorName;
    this.tutorPersona = tutorPersona;
    this.language = language;
    this.teachingMode = teachingMode;
    this.chapter = chapter;
    this.voiceName = GEMINI_VOICE_MAP[String(tutorId).toLowerCase()] || "Puck";

    this.ws = null;
    this.isReady = false;
    this.isClosed = false;
    this._connectPromise = null;
    this._activeTurn = null;
    this._stepCounter = 0;
  }

  async connect(timeoutMs = 6000) {
    if (this.isReady && this.ws && this.ws.readyState === WebSocket.OPEN) {
      return true;
    }
    if (this._connectPromise) return this._connectPromise;

    this._connectPromise = (async () => {
      const apiKey = await getGeminiLiveApiKey();
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY not configured for Live Audio");
      }

      const url = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;

      return await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            this.close();
            reject(new Error("Gemini Live WebSocket setup timeout"));
          }
        }, timeoutMs);

        const ws = new WebSocket(url);
        this.ws = ws;

        ws.on("open", () => {
          const setupPayload = {
            setup: {
              model: GEMINI_LIVE_MODEL,
              generationConfig: {
                responseModalities: ["AUDIO"],
                thinkingConfig: {
                  thinkingBudget: 0,
                },
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: {
                      voiceName: this.voiceName,
                    },
                  },
                },
              },
              outputAudioTranscription: {},
              systemInstruction: {
                parts: [
                  {
                    text: buildLiveTuitionSystemInstruction({
                      tutorName: this.tutorName,
                      tutorPersona: this.tutorPersona,
                      language: this.language,
                      teachingMode: this.teachingMode,
                      chapter: this.chapter,
                    }),
                  },
                ],
              },
              tools: [
                {
                  functionDeclarations: [
                    {
                      name: "write_board_step",
                      description:
                        "Write a clean step, formula, calculation, or final answer onto the student's live notebook board while teaching.",
                      parameters: {
                        type: "OBJECT",
                        properties: {
                          title: {
                            type: "STRING",
                            description: "Short step heading e.g. 'Step 1: Formula' or 'Final Answer'",
                          },
                          content: {
                            type: "STRING",
                            description:
                              "Clean mathematical or chemical notation using Unicode (², ³, √, ×, ÷, →, π, θ, H₂SO₄)",
                          },
                          stepType: {
                            type: "STRING",
                            description: "One of: given, formula, step, reaction, answer",
                          },
                        },
                        required: ["title", "content"],
                      },
                    },
                  ],
                },
              ],
            },
          };

          ws.send(JSON.stringify(setupPayload));
        });

        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(raw.toString("utf8"));

            if (msg.setupComplete && !settled) {
              settled = true;
              clearTimeout(timer);
              this.isReady = true;
              resolve(true);
              return;
            }

            this._handleServerMessage(msg);
          } catch (e) {
            console.warn("[GeminiLive] Parse error:", e.message);
          }
        });

        ws.on("error", (err) => {
          console.warn("[GeminiLive] WS error:", err.message);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          } else if (this._activeTurn) {
            this._activeTurn.fail(err);
          }
        });

        ws.on("close", (code, reasonBuf) => {
          this.isReady = false;
          this._connectPromise = null;
          const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`Gemini Live closed before ready (${code}: ${reason})`));
          } else if (this._activeTurn) {
            this._activeTurn.finish();
          }
        });
      });
    })();

    try {
      return await this._connectPromise;
    } catch (err) {
      this._connectPromise = null;
      throw err;
    }
  }

  _handleServerMessage(msg) {
    const turn = this._activeTurn;
    if (!turn) return;

    // 1. Handle tool calls (write_board_step) immediately & respond so Gemini continues speaking seamlessly
    if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
      const responses = [];
      for (const call of msg.toolCall.functionCalls) {
        if (call.name === "write_board_step") {
          const args = call.args || {};
          const stepObj = {
            stepIndex: this._stepCounter,
            stepNumber: this._stepCounter + 1,
            title: String(args.title || `Step ${this._stepCounter + 1}`).trim(),
            content: formatDisplayMath(String(args.content || "").trim()),
            type: String(args.stepType || "step").trim().toLowerCase(),
            speak: "",
          };
          this._stepCounter++;
          turn.boardSteps.push(stepObj);
          turn.pendingBoardStep = stepObj;
          if (turn.onBoardStep) {
            turn.onBoardStep(stepObj);
          }
        }
        responses.push({
          id: call.id,
          name: call.name,
          response: { ok: true },
        });
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN && responses.length > 0) {
        this.ws.send(
          JSON.stringify({
            toolResponse: { functionResponses: responses },
          })
        );
      }
    }

    // 2. Handle streamed audio + output transcription
    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.outputTranscription?.text) {
      turn.transcriptBuffer += sc.outputTranscription.text;
      turn.fullTranscript += sc.outputTranscription.text;
    }

    const parts = sc.modelTurn?.parts || [];
    for (const part of parts) {
      if (part.inlineData?.data && String(part.inlineData?.mimeType || "").startsWith("audio/pcm")) {
        const buf = Buffer.from(part.inlineData.data, "base64");
        turn.pcmChunks.push(buf);
        turn.pcmBytes += buf.length;
      } else if (part.text && part.thought !== true) {
        // Only accept non-thought text parts (outputTranscription is primary)
        if (!sc.outputTranscription?.text) {
          turn.transcriptBuffer += part.text;
          turn.fullTranscript += part.text;
        }
      }
    }

    // Flush first audio chunk FAST (~0.55s = 26,400 bytes at 24kHz 16-bit mono) for ultra-low latency,
    // then ~1.1s chunks (52,800 bytes) for smooth continuous playback without seams!
    const thresholdBytes = turn.chunkIndex === 0 ? 26400 : 52800;
    if (turn.pcmBytes >= thresholdBytes) {
      this._flushTurnAudio(turn);
    }

    if (sc.turnComplete || sc.interrupted) {
      this._flushTurnAudio(turn, true);
      turn.finish();
    }
  }

  _flushTurnAudio(turn, isFinal = false) {
    if (turn.pcmBytes <= 0 && !turn.pendingBoardStep) return;
    if (!isFinal && turn.pcmBytes <= 0) return;

    const pcmMerged = turn.pcmBytes > 0 ? Buffer.concat(turn.pcmChunks) : null;
    turn.pcmChunks = [];
    turn.pcmBytes = 0;

    const wavBase64 = pcmMerged ? pcm24kToWavBase64(pcmMerged, 24000) : null;
    const chunkText = formatDisplayMath(turn.transcriptBuffer.trim());
    turn.transcriptBuffer = "";

    const boardStep = turn.pendingBoardStep || null;
    turn.pendingBoardStep = null;

    if (!wavBase64 && !chunkText && !boardStep) return;

    const idx = turn.chunkIndex++;
    if (turn.onChunk) {
      turn.onChunk({
        chunkIndex: idx,
        text: chunkText,
        audioBase64: wavBase64,
        boardStep,
        voiceProvider: wavBase64 ? "gemini_live" : "native",
        speaker: this.voiceName,
        tutorName: this.tutorName,
      });
    }
  }

  /**
   * Send a student spoken/typed/image turn to the warm Gemini Live session
   * and stream back native audio chunks + synced blackboard steps.
   */
  async sendTurn({
    userSpeech = "",
    imageBase64 = null,
    imageMimeType = "image/jpeg",
    signal,
    onChunk,
    onBoardStep,
  }) {
    await this.connect();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Gemini Live socket not open");
    }

    // Cancel any previous turn cleanly
    if (this._activeTurn) {
      this._activeTurn.finish();
    }
    this._stepCounter = 0;

    return await new Promise((resolve, reject) => {
      let done = false;
      const turn = {
        chunkIndex: 0,
        pcmChunks: [],
        pcmBytes: 0,
        transcriptBuffer: "",
        fullTranscript: "",
        boardSteps: [],
        pendingBoardStep: null,
        onChunk,
        onBoardStep,
        finish: () => {
          if (done) return;
          done = true;
          clearTimeout(turnTimeout);
          if (this._activeTurn === turn) this._activeTurn = null;
          resolve({
            reply: formatDisplayMath(turn.fullTranscript.trim()),
            totalChunks: turn.chunkIndex,
            boardSteps: turn.boardSteps,
            voiceProvider: turn.chunkIndex > 0 ? "gemini_live" : "native",
            speaker: this.voiceName,
            tutorName: this.tutorName,
          });
        },
        fail: (err) => {
          if (done) return;
          done = true;
          clearTimeout(turnTimeout);
          if (this._activeTurn === turn) this._activeTurn = null;
          reject(err);
        },
      };

      const turnTimeout = setTimeout(() => {
        if (!done) {
          this._flushTurnAudio(turn, true);
          if (turn.chunkIndex > 0) {
            turn.finish();
          } else {
            turn.fail(new Error("Gemini Live response timeout"));
          }
        }
      }, 22000);

      if (signal) {
        if (signal.aborted) {
          turn.finish();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            turn.finish();
          },
          { once: true }
        );
      }

      this._activeTurn = turn;

      const parts = [];
      if (imageBase64 && String(imageBase64).trim().length > 20) {
        const cleanB64 = String(imageBase64).replace(/^data:image\/\w+;base64,/, "");
        parts.push({
          inlineData: {
            mimeType: imageMimeType || "image/jpeg",
            data: cleanB64,
          },
        });
      }

      const promptText =
        (userSpeech && userSpeech.trim()) ||
        "Please read this question from the image and explain the full solution step-by-step like a tuition teacher.";
      parts.push({ text: promptText });

      const clientContentPayload = {
        clientContent: {
          turns: [
            {
              role: "user",
              parts,
            },
          ],
          turnComplete: true,
        },
      };

      this.ws.send(JSON.stringify(clientContentPayload));
    });
  }

  interrupt() {
    if (this._activeTurn) {
      this._activeTurn.finish();
    }
  }

  close() {
    this.isClosed = true;
    this.isReady = false;
    if (this._activeTurn) {
      this._activeTurn.finish();
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {}
      this.ws = null;
    }
  }
}

// Active Gemini Live session pool keyed by sessionId (auto-cleaned on end/disconnect)
const _liveSessions = new Map();

export function getOrCreateGeminiLiveSession(config) {
  const key = String(config.sessionId || "");
  let sess = _liveSessions.get(key);
  if (sess && !sess.isClosed) {
    return sess;
  }
  sess = new GeminiLiveSession(config);
  _liveSessions.set(key, sess);
  return sess;
}

export function closeGeminiLiveSession(sessionId) {
  const key = String(sessionId || "");
  const sess = _liveSessions.get(key);
  if (sess) {
    sess.close();
    _liveSessions.delete(key);
  }
}

export default {
  getGeminiLiveApiKey,
  pcm24kToWavBase64,
  GeminiLiveSession,
  getOrCreateGeminiLiveSession,
  closeGeminiLiveSession,
};
