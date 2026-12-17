"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// ────────────────────────────────────────────────────────────────────────────
// Minimal ambient typings for the browser Web Speech API (not in lib.dom for
// all TS configs). We only type what we use.
// ────────────────────────────────────────────────────────────────────────────
interface SpeechRecognitionResultLike {
  0: { transcript: string };
  isFinal: boolean;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function speechSupported(): boolean {
  return getRecognitionCtor() !== null;
}

// How long to wait in silence before treating the user's turn as finished.
// Frightened people pause a lot, so this is deliberately patient.
const SILENCE_MS = 2200;
const UNFINISHED_SILENCE_MS = 4500; // they stopped on "and…", "because…", "um…"
const NO_SPEECH_MS = 10000; // time allowed to START talking

const UNFINISHED_WORDS = new Set(
  (
    "and but so because that who which when where if then or the a an to of with my his her their he she they i is was um uh umm hmm like " +
    "और लेकिन पर क्योंकि कि जो जब तो फिर मैं वो वह मेरा मेरी मेरे उसने " +
    "y pero porque que cuando si mi el la de con " +
    "و لكن لأن أن ثم " +
    "এবং আর কিন্তু কারণ যে যখন আমি আমার"
  ).split(" ")
);

// One of these on its own is enough to interrupt NISUP.
const INTERRUPT_WORDS = new Set(
  (
    "stop wait listen help no sorry hello pause " +
    "रुको रुकिए रुकें सुनो सुनिए नहीं मदद बचाओ बस " +
    "para espera escucha ayuda no " +
    "توقف انتظر اسمع لا ساعدني " +
    "থামো থামুন শোনো শুনুন না সাহায্য"
  ).split(" ")
);

function words(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/’/g, "'")
      .match(/[\p{L}\p{M}\p{N}']+/gu) ?? []
  );
}

export function silenceFor(text: string): number {
  const last = words(text).pop();
  return last && UNFINISHED_WORDS.has(last)
    ? UNFINISHED_SILENCE_MS
    : SILENCE_MS;
}

// The mic also hears NISUP's own voice through the speakers. Compare what was
// heard with what NISUP is saying: returns the user's words once someone is
// really talking over it, or null while it is only echo.
export function userSpeechOver(heard: string, spoken: string): string | null {
  const heardWords = words(heard);
  if (!heardWords.length) return null;
  const echo = new Set(words(spoken));
  if (!echo.size) return heard.trim(); // NISUP is silent, so this is the user
  // A half-heard word ("some" of "somewhere") is still echo.
  const isNew = (w: string) =>
    !echo.has(w) &&
    !(w.length >= 4 && [...echo].some((e) => e.startsWith(w)));
  const recent = heardWords.slice(-4);
  const interrupted =
    recent.some((w) => isNew(w) && INTERRUPT_WORDS.has(w)) ||
    recent.filter(isNew).length >= 2;
  if (!interrupted) return null;
  // Drop the echo that came before the user's first own word.
  const tail = heardWords.slice(-4).findIndex(isNew);
  return heardWords.slice(heardWords.length - recent.length + tail).join(" ");
}

// Phones beep and duck audio whenever the mic opens, so there the user taps to
// interrupt instead of talking over NISUP.
function canListenWhileSpeaking(): boolean {
  return (
    speechSupported() && !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)
  );
}

// ────────────────────────────────────────────────────────────────────────────
// useSpeechRecognition — speech-to-text (FREE, browser-native).
// start()  — listen to one full user turn.
// guard()  — listen in the background while NISUP thinks or speaks; if the user
//            talks, onInterrupt fires and it becomes a normal user turn.
// ────────────────────────────────────────────────────────────────────────────
interface Session {
  guarding: boolean;
  done: boolean;
  finish: () => void;
  cancel: () => void;
}

export function useSpeechRecognition(locale: string) {
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [supported, setSupported] = useState(false);
  const sessionRef = useRef<Session | null>(null);

  useEffect(() => {
    setSupported(speechSupported());
    return () => sessionRef.current?.cancel(); // never leave the mic open
  }, []);

  const open = useCallback(
    (
      onDone: (text: string) => void,
      guardOpts?: { spoken: () => string; onInterrupt: () => void }
    ) => {
      const Ctor = getRecognitionCtor();
      if (!Ctor) return;
      sessionRef.current?.cancel();

      let recognition: SpeechRecognitionLike | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let restartTimer: ReturnType<typeof setTimeout> | null = null;
      let saved = ""; // finished text from earlier recognition runs
      let finalText = "";
      let interimText = "";

      const heard = () => `${saved}${finalText}${interimText}`.trim();
      const clearTimer = () => {
        if (timer) clearTimeout(timer);
        timer = null;
      };

      const close = () => {
        if (session.done) return false;
        session.done = true;
        clearTimer();
        if (restartTimer) clearTimeout(restartTimer);
        try {
          recognition?.abort();
        } catch {
          /* already stopped */
        }
        if (sessionRef.current === session) {
          sessionRef.current = null;
          setListening(false);
          setInterim("");
        }
        return true;
      };

      const session: Session = {
        guarding: !!guardOpts,
        done: false,
        cancel: () => void close(),
        finish: () => {
          const text = heard();
          if (close() && text) onDone(text);
        },
      };
      sessionRef.current = session;

      const armSilence = (ms: number) => {
        clearTimer();
        timer = setTimeout(session.finish, ms);
      };

      const run = () => {
        if (session.done) return;
        const rec = new Ctor();
        recognition = rec;
        rec.lang = locale;
        rec.continuous = true;
        rec.interimResults = true;
        finalText = "";
        interimText = "";
        let skipBefore = 0; // results that were echo, or already counted
        let echoWords = 0; // echo at the start of result number skipBefore

        rec.onresult = (e) => {
          if (session.done) return;
          finalText = "";
          interimText = "";
          for (let i = skipBefore; i < e.results.length; i++) {
            let text = e.results[i][0].transcript;
            if (i === skipBefore && echoWords)
              text = text.trim().split(/\s+/).slice(echoWords).join(" ");
            if (e.results[i].isFinal) finalText += text + " ";
            else interimText += text;
          }
          if (session.guarding) {
            const own = userSpeechOver(heard(), guardOpts?.spoken() ?? "");
            if (own === null) return;
            session.guarding = false;
            setListening(true);
            guardOpts?.onInterrupt();
            const last = e.results.length - 1;
            if (e.results[last].isFinal) {
              saved = own + " ";
              skipBefore = e.results.length;
              finalText = "";
            } else {
              // The current phrase is still being revised; keep reading it.
              skipBefore = last;
              const phrase = e.results[last][0].transcript.trim().split(/\s+/);
              echoWords = Math.max(0, phrase.length - own.split(" ").length);
              finalText = "";
              interimText = phrase.slice(echoWords).join(" ");
            }
          }
          setInterim(heard());
          armSilence(silenceFor(heard()));
        };
        rec.onerror = (e) => {
          // "no-speech" and "aborted" are routine; onend restarts for those.
          if (/not-allowed|audio-capture|network|language/.test(e.error)) close();
        };
        rec.onend = () => {
          if (session.done) return;
          // Browsers end recognition on their own schedule, often mid-thought.
          // Only our own silence timer decides that the user has finished.
          saved = session.guarding ? "" : heard() ? heard() + " " : "";
          finalText = "";
          interimText = "";
          restartTimer = setTimeout(run, 250);
        };
        try {
          rec.start();
        } catch {
          close();
        }
      };

      run();
      if (!session.done && !session.guarding) {
        setListening(true);
        armSilence(NO_SPEECH_MS);
      }
    },
    [locale]
  );

  const start = useCallback(
    (onDone: (text: string) => void) => open(onDone),
    [open]
  );

  const guard = useCallback(
    (
      onDone: (text: string) => void,
      opts: { spoken: () => string; onInterrupt: () => void }
    ) => {
      if (canListenWhileSpeaking()) open(onDone, opts);
    },
    [open]
  );

  // The user tapped to say "I'm done": send what we have.
  const stop = useCallback(() => sessionRef.current?.finish(), []);
  // Close the mic and discard; with guardOnly, leave a real user turn alone.
  const cancel = useCallback((guardOnly = false) => {
    const s = sessionRef.current;
    if (s && (!guardOnly || s.guarding)) s.cancel();
  }, []);

  return { listening, interim, supported, start, guard, stop, cancel };
}

// ────────────────────────────────────────────────────────────────────────────
// speak — text-to-speech (FREE, browser-native). Returns a stop function.
// ────────────────────────────────────────────────────────────────────────────

// Prefer the most human voice installed for this language.
function pickVoice(locale: string): SpeechSynthesisVoice | undefined {
  const norm = (l: string) => l.replace("_", "-").toLowerCase();
  const lang = norm(locale).split("-")[0];
  const score = (v: SpeechSynthesisVoice) =>
    (/natural|neural|premium|enhanced/i.test(v.name) ? 8 : 0) +
    (/google|online|samantha/i.test(v.name) ? 4 : 0) +
    (norm(v.lang) === norm(locale) ? 1 : 0);
  return window.speechSynthesis
    .getVoices()
    .filter((v) => norm(v.lang).split("-")[0] === lang)
    .sort((a, b) => score(b) - score(a))[0];
}

// Only the newest call may fire callbacks, so an interrupted reply can never
// re-open or close the mic after the user has started talking.
let speechRun = 0;

export function speak(
  text: string,
  locale: string,
  handlers?: { onStart?: () => void; onEnd?: () => void }
): () => void {
  if (typeof window === "undefined" || !window.speechSynthesis) {
    handlers?.onEnd?.();
    return () => {};
  }
  const synth = window.speechSynthesis;
  synth.cancel();
  const run = ++speechRun;

  // Sentence by sentence: natural breaths, and it stops cleanly when interrupted.
  const sentences = (text.match(/[^.!?।؟]+[.!?।؟]*/g) ?? [text])
    .map((s) => s.trim())
    .filter(Boolean);

  const sayNext = (i: number) => {
    if (run !== speechRun) return;
    if (i >= sentences.length) {
      handlers?.onEnd?.();
      return;
    }
    const utter = new SpeechSynthesisUtterance(sentences[i]);
    utter.lang = locale;
    utter.rate = 0.94;
    utter.pitch = 1;
    const voice = pickVoice(locale);
    if (voice) utter.voice = voice;
    if (i === 0) utter.onstart = () => run === speechRun && handlers?.onStart?.();
    let moved = false;
    const next = () => {
      if (moved) return;
      moved = true;
      setTimeout(() => sayNext(i + 1), i + 1 < sentences.length ? 180 : 0);
    };
    utter.onend = next;
    utter.onerror = next;
    synth.speak(utter);
  };

  // Voices load asynchronously; wait briefly so the first line isn't robotic.
  if (synth.getVoices().length) sayNext(0);
  else {
    let begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      sayNext(0);
    };
    synth.addEventListener?.("voiceschanged", begin, { once: true });
    setTimeout(begin, 600);
  }
  return () => {
    if (run === speechRun) stopSpeaking();
  };
}

export function stopSpeaking() {
  speechRun++;
  if (typeof window !== "undefined" && window.speechSynthesis)
    window.speechSynthesis.cancel();
}
