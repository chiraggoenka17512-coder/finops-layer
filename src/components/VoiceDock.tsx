import React, { useEffect, useRef, useState } from "react";
import { Mic, MicOff, Send, Volume2, VolumeX, Sparkles } from "lucide-react";
import { buildWsUrl } from "../api";

interface Props {
  onTaskTriggered?: () => void;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<{ 0: { transcript: string } }>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export function VoiceDock({ onTaskTriggered }: Props) {
  const [connected, setConnected] = useState(false);
  const [listening, setListening] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [input, setInput] = useState("");
  const [lastReply, setLastReply] = useState<string>("");
  const wsRef = useRef<WebSocket | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);

  useEffect(() => {
    let active = true;
    const connect = () => {
      try {
        const ws = new WebSocket(buildWsUrl("/ws/voice"));
        wsRef.current = ws;
        ws.onopen = () => {
          if (active) setConnected(true);
        };
        ws.onclose = () => {
          if (active) setConnected(false);
        };
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as {
              type?: string;
              text?: string;
              summary_text?: string;
              changeset_id?: string | null;
            };
            const text = msg.text || msg.summary_text || "";
            if (text) {
              setLastReply(text);
              if (ttsEnabled && "speechSynthesis" in window) {
                window.speechSynthesis.cancel();
                window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
              }
            }
            if (msg.type === "task_reply" || msg.changeset_id) {
              onTaskTriggered?.();
            }
          } catch {
            // ignore non-JSON frames
          }
        };
      } catch {
        // ignore connection errors
      }
    };
    connect();
    return () => {
      active = false;
      wsRef.current?.close();
    };
  }, [onTaskTriggered, ttsEnabled]);

  const sendCommand = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ type: "transcript", text: trimmed }));
    setInput("");
  };

  const requestVoiceBriefing = () => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ type: "request_briefing" }));
  };

  const toggleMic = () => {
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SR = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SR) {
      setLastReply("Browser speech recognition unavailable; type your voice command below.");
      return;
    }
    if (listening && recRef.current) {
      recRef.current.stop();
      setListening(false);
      return;
    }
    const recognition = new SR();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.onresult = (ev) => {
      const transcript = ev.results[0]?.[0]?.transcript || "";
      if (transcript) {
        setInput(transcript);
        sendCommand(transcript);
      }
    };
    recognition.onend = () => setListening(false);
    recognition.onerror = () => setListening(false);
    recRef.current = recognition;
    setListening(true);
    recognition.start();
  };

  return (
    <div className="border-b border-[#1E293B] bg-[#0F172A] px-6 py-2.5">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={toggleMic}
          title="Live Voice Microphone"
          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors ${
            listening
              ? "border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]"
              : "border-[#1E293B] bg-[#111827] text-[#94A3B8] hover:text-[#F8FAFC]"
          }`}
        >
          {listening ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
          <span>Voice</span>
        </button>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendCommand(input);
          }}
          className="flex-1 flex items-center gap-2"
        >
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Speak or type a voice command (e.g. 'Summarize open GSTR-2B issues' or 'Batch pending invoices')..."
            className="w-full bg-[#0B1120] border border-[#1E293B] rounded-md px-3 py-1.5 text-xs text-[#F8FAFC] placeholder-[#64748B] focus:outline-none focus:border-[#38BDF8]"
          />
          <button
            type="submit"
            disabled={!connected || !input.trim()}
            className="px-2.5 py-1.5 rounded-md bg-[#1E293B] hover:bg-[#334155] text-[#F8FAFC] text-xs font-medium flex items-center gap-1.5 disabled:opacity-40"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Send</span>
          </button>
        </form>

        <button
          type="button"
          onClick={requestVoiceBriefing}
          disabled={!connected}
          className="px-2.5 py-1.5 rounded-md border border-[#1E293B] bg-[#111827] hover:border-[#38BDF8] text-xs text-[#CBD5E1] flex items-center gap-1.5 disabled:opacity-40"
        >
          <Sparkles className="w-3.5 h-3.5 text-[#38BDF8]" />
          <span>Morning Briefing</span>
        </button>

        <button
          type="button"
          onClick={() => setTtsEnabled((v) => !v)}
          title="Toggle spoken voice playback"
          className="p-1.5 rounded-md border border-[#1E293B] bg-[#111827] text-[#94A3B8] hover:text-[#F8FAFC]"
        >
          {ttsEnabled ? <Volume2 className="w-3.5 h-3.5 text-[#38BDF8]" /> : <VolumeX className="w-3.5 h-3.5" />}
        </button>
      </div>

      {lastReply && (
        <p className="mt-2 text-xs text-[#CBD5E1] leading-relaxed border-t border-[#1E293B]/60 pt-2">
          <span className="font-mono text-[#38BDF8] mr-2">VOICE</span>
          {lastReply}
        </p>
      )}
    </div>
  );
}
