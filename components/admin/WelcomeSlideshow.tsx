"use client";

import { useEffect, useState, type ReactNode } from "react";
import { DbsLogo } from "@/components/layout/DbsLogo";
import { cn } from "@/lib/cn";

/**
 * Premium animated welcome slideshow for the admin login page, rendered
 * directly above the password form (visible before authentication).
 *
 * - five German sentences, one at a time (~3.8s each),
 * - cinematic fade/zoom in, fade-out upward between sentences,
 * - the final welcome message gets a glow and stays visible forever,
 * - CSS-only animations (no new dependencies),
 * - `prefers-reduced-motion` disables all motion.
 */

const HOLD_MS = 3200;
const EXIT_MS = 600;

interface Slide {
  content: ReactNode;
  final?: boolean;
}

const SLIDES: Slide[] = [
  {
    content: (
      <>
        „Hast du <span className="dbs-red">Schwierigkeiten</span> beim{" "}
        <span className="dbs-gold">Deutschlernen</span>?“
      </>
    ),
  },
  {
    content: (
      <>
        „Suchst du ein <span className="dbs-red">klares Lernprogramm</span> und einen{" "}
        <span className="dbs-gold">strukturierten Lernplan</span>?“
      </>
    ),
  },
  {
    content: (
      <>
        „Möchtest du <span className="dbs-red">praktische Erklärungen</span> und{" "}
        <span className="dbs-gold">effektive Lernmethoden</span>?“
      </>
    ),
  },
  {
    content: (
      <>
        „Möchtest du{" "}
        <span className="dbs-gold">realistische Prüfungssimulationen</span> machen?“
      </>
    ),
  },
  {
    final: true,
    content: (
      <>
        „Herzlich willkommen bei uns im{" "}
        <span className="dbs-wordmark" aria-label="DBS">
          <span style={{ color: "#111111" }}>D</span>
          <span style={{ color: "#dd0000" }}>B</span>
          <span style={{ color: "#e0a800" }}>S</span>
        </span>
        !“
      </>
    ),
  },
];

const STYLES = `
@keyframes dbs-welcome-in {
  from { opacity: 0; transform: scale(0.965) translateY(14px); filter: blur(4px); }
  to { opacity: 1; transform: scale(1) translateY(0); filter: blur(0); }
}
@keyframes dbs-welcome-out {
  from { opacity: 1; transform: translateY(0); }
  to { opacity: 0; transform: translateY(-22px); }
}
@keyframes dbs-welcome-glow {
  0%, 100% { text-shadow: 0 0 0 rgba(221, 0, 0, 0), 0 0 0 rgba(224, 168, 0, 0); }
  50% { text-shadow: 0 0 22px rgba(221, 0, 0, 0.28), 0 0 48px rgba(224, 168, 0, 0.35); }
}
@keyframes dbs-welcome-pop {
  0% { transform: scale(1); }
  45% { transform: scale(1.05); }
  100% { transform: scale(1); }
}
.dbs-welcome-slide {
  animation: dbs-welcome-in 0.85s cubic-bezier(0.22, 0.61, 0.36, 1) both;
  will-change: opacity, transform;
}
.dbs-welcome-slide.is-leaving {
  animation: dbs-welcome-out 0.6s cubic-bezier(0.4, 0, 0.7, 0.2) both;
}
.dbs-welcome-slide.is-final {
  animation: dbs-welcome-in 0.95s cubic-bezier(0.22, 0.61, 0.36, 1) both;
}
.dbs-welcome-slide.is-final .dbs-wordmark {
  animation: dbs-welcome-glow 3.2s ease-in-out 1s infinite;
}
.dbs-red {
  color: #dd0000;
  font-weight: 700;
  display: inline-block;
  animation: dbs-welcome-pop 0.6s ease 0.5s both;
}
.dbs-gold {
  color: #e0a800;
  font-weight: 600;
}
.dbs-wordmark {
  display: inline-block;
  font-weight: 900;
  letter-spacing: -0.02em;
}
@media (prefers-reduced-motion: reduce) {
  .dbs-welcome-slide,
  .dbs-welcome-slide.is-leaving,
  .dbs-welcome-slide.is-final,
  .dbs-welcome-slide.is-final .dbs-wordmark,
  .dbs-red,
  .animate-float {
    animation: none !important;
    opacity: 1 !important;
    transform: none !important;
    filter: none !important;
  }
  .dbs-dot {
    transition: none !important;
  }
}
`;

export function WelcomeSlideshow() {
  const [index, setIndex] = useState(0);
  const [leaving, setLeaving] = useState(false);

  // Hold the current sentence, then start its fade-out (the final one stays).
  useEffect(() => {
    const slide = SLIDES[index];
    if (slide.final) return;
    const timer = window.setTimeout(() => setLeaving(true), HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [index]);

  // After the fade-out, advance to the next sentence.
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => {
      setIndex((current) => Math.min(current + 1, SLIDES.length - 1));
      setLeaving(false);
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const slide = SLIDES[index];

  return (
    <section
      aria-label="Willkommen bei DBS"
      className="relative isolate overflow-hidden border-b border-gray-100 bg-white"
    >
      <style>{STYLES}</style>

      {/* Soft brand gradients + decorative background shapes */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-10"
        style={{
          background:
            "radial-gradient(900px 340px at 10% -20%, rgba(221, 0, 0, 0.09), transparent 62%)," +
            "radial-gradient(860px 320px at 92% -10%, rgba(255, 204, 0, 0.18), transparent 62%)," +
            "linear-gradient(180deg, #ffffff 0%, #fffdfd 100%)",
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -left-16 top-6 -z-10 h-44 w-44 rounded-full bg-brand-100/60 blur-3xl animate-float"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -right-12 bottom-0 -z-10 h-40 w-40 rounded-full bg-gold-200/70 blur-3xl animate-float"
        style={{ animationDelay: "1.4s" }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute right-[18%] top-8 -z-10 h-24 w-24 rounded-full border border-brand-200/70"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute left-[14%] bottom-6 -z-10 h-16 w-16 rotate-12 rounded-2xl border border-gold-300/70"
      />

      <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 sm:py-14">
        <div className="flex flex-col items-center gap-6">
          <div className="flex flex-col items-center gap-3">
            <DbsLogo size="sm" align="center" />
            <span className="inline-flex items-center gap-2 rounded-full border border-brand-100 bg-brand-50 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.22em] text-brand-600">
              <span className="h-1.5 w-1.5 rounded-full bg-brand-600" />
              Willkommen
            </span>
          </div>

          <div
            className="flex min-h-[clamp(7.5rem,24vw,12.5rem)] w-full items-center justify-center px-1 text-center"
            data-testid="dbs-welcome-stage"
          >
            <p
              key={index}
              data-testid="dbs-welcome-slide"
              data-slide-index={index}
              className={cn(
                "dbs-welcome-slide max-w-4xl text-balance font-bold tracking-tight text-ink-900",
                "text-[clamp(1.45rem,4.6vw,3.1rem)] leading-[1.18]",
                leaving && "is-leaving",
                !leaving && slide.final && "is-final",
              )}
            >
              {slide.content}
            </p>
          </div>

          <div aria-hidden className="flex items-center justify-center gap-1.5">
            {SLIDES.map((entry, dotIndex) => (
              <span
                key={dotIndex}
                className={cn(
                  "dbs-dot h-1.5 rounded-full transition-all duration-500",
                  dotIndex === index
                    ? "w-6 bg-brand-600"
                    : dotIndex < index
                      ? "w-1.5 bg-gold-500"
                      : "w-1.5 bg-gray-200",
                  entry.final && dotIndex === index ? "shadow-glow-gold" : "",
                )}
              />
            ))}
          </div>
        </div>
      </div>

      <div
        aria-hidden
        className="h-1 w-full bg-gradient-to-r from-brand-600 via-gold-400 to-brand-600 opacity-80"
      />
    </section>
  );
}
