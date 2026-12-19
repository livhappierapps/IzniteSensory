import { useEffect, useState } from "react";
import { normalizeApiOrigin } from "@iznite-sensory/audio-core";
import { Helmet } from "react-helmet-async";
import { Download, Smartphone, Shield, Zap } from "lucide-react";

// When VITE_API_BASE_URL is set (Cloudflare Pages deployment) the APK download
// lives on the Render API host, not same-origin. Empty string = same-origin (API and web on the same host).
const API_BASE = import.meta.env.VITE_API_BASE_URL
  ? normalizeApiOrigin(import.meta.env.VITE_API_BASE_URL)
  : "";
const APK_URL = `${API_BASE}/api/download/apk`;

const steps = [
  { icon: Download, text: "Tap Download — your browser will save the file" },
  {
    icon: Shield,
    text: 'Open it and tap "Install" — allow unknown sources if prompted',
  },
  { icon: Zap, text: "Launch AIs & Ears for text and snapshots" },
];

export default function Install() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_BASE}/api/download/status`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setAvailable(data?.apkAvailable === true))
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return (
    <>
      <Helmet>
        <title>Install AIs & Ears — Android</title>
        <meta name="robots" content="noindex" />
      </Helmet>

      <div
        className="min-h-screen flex flex-col items-center justify-center px-6 py-12 text-center"
        style={{ background: "#121f30" }}
      >
        {/* Icon */}
        <div
          className="w-36 h-36 rounded-3xl overflow-hidden mb-6 shadow-2xl"
          style={{ border: "2px solid #82C4B0" }}
        >
          <img
            src="/icon.jpg"
            alt="AIs & Ears"
            className="w-full h-full object-cover"
          />
        </div>

        {/* Title */}
        <h1
          className="text-5xl font-light mb-2"
          style={{
            fontFamily: "Cormorant Garamond, Georgia, serif",
            color: "#e8f4f1",
          }}
        >
          AIs & Ears
        </h1>
        <p
          className="text-sm tracking-widest uppercase mb-2"
          style={{ fontFamily: "Raleway, sans-serif", color: "#82C4B0" }}
        >
          Android Preview Build
        </p>
        <p
          className="text-base mb-10 max-w-xs"
          style={{ fontFamily: "Raleway, sans-serif", color: "#7a9db0" }}
        >
          Android live voice is not ready yet. Text, snapshots and optional
          music analysis are the current preview features.
        </p>

        {/* Download Button */}
        {available ? (
          <a
            href={APK_URL}
            className="flex items-center gap-3 px-10 py-4 rounded-2xl text-lg font-medium transition-opacity hover:opacity-90 active:opacity-75 mb-12 shadow-lg"
            style={{
              background: "#82C4B0",
              color: "#121f30",
              fontFamily: "Raleway, sans-serif",
              textDecoration: "none",
            }}
          >
            <Download size={22} strokeWidth={2} />
            Download APK
          </a>
        ) : (
          <p className="mb-12 text-muted-foreground">
            No approved Android APK is available right now.
          </p>
        )}

        {/* Steps */}
        {available && (
          <div className="flex flex-col gap-5 max-w-xs w-full text-left">
            {steps.map(({ icon: Icon, text }, i) => (
              <div key={i} className="flex items-start gap-4">
                <div
                  className="flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center"
                  style={{ background: "#172538" }}
                >
                  <Icon
                    size={16}
                    style={{ color: "#82C4B0" }}
                    strokeWidth={1.5}
                  />
                </div>
                <p
                  className="text-sm leading-relaxed pt-1"
                  style={{
                    fontFamily: "Raleway, sans-serif",
                    color: "#7a9db0",
                  }}
                >
                  {text}
                </p>
              </div>
            ))}
          </div>
        )}
        {/* Requirements */}
        <div className="flex items-center gap-2 mt-10">
          <Smartphone size={13} style={{ color: "#4a6b7a" }} />
          <p
            className="text-xs"
            style={{ fontFamily: "Raleway, sans-serif", color: "#4a6b7a" }}
          >
            Compatibility and download size depend on the approved build
          </p>
        </div>
      </div>
    </>
  );
}
