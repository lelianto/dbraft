"use client";

import {useEffect, useState} from "react";
import {Check, Copy} from "lucide-react";
import {toast, Toaster} from "sonner";

export function CopyCommand({command, label}: {command: string; label: string}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      toast.success("Command copied");
    } catch {
      toast.error("Couldn't copy. You can select the command and copy it manually.");
    }
  }

  return <button type="button" className="landing-copy" onClick={() => void copy()} aria-label={label} data-copied={copied}><Copy size={16} aria-hidden="true"/><Check size={16} aria-hidden="true"/></button>;
}

/** Render once per page. Every CopyCommand reports through it. */
export function CopyStatus() {
  return <Toaster theme="light" position="bottom-right"/>;
}
