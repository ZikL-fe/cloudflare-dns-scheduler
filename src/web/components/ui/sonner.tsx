"use client";

import { Toaster as Sonner, type ToasterProps } from "sonner";
import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react";

/**
 * shadcn/ui's Sonner toaster. TempoDNS is a fixed dark console, so the theme is
 * explicit instead of reading the host theme provider. Colours and radii are
 * mapped to the Midnight tokens; stacking, timers, swipe-to-dismiss and the
 * accessible live regions come from Sonner.
 */
const Toaster = (props: ToasterProps) => (
  <Sonner
    theme="dark"
    className="toaster group tempo-toaster"
    icons={{
      success: <CircleCheckIcon size={18} aria-hidden="true" />,
      info: <InfoIcon size={18} aria-hidden="true" />,
      warning: <TriangleAlertIcon size={18} aria-hidden="true" />,
      error: <OctagonXIcon size={18} aria-hidden="true" />,
      loading: <Loader2Icon size={18} className="spin" aria-hidden="true" />,
    }}
    style={
      {
        "--normal-bg": "#101c31",
        "--normal-text": "var(--text)",
        "--normal-border": "rgba(148, 163, 184, 0.25)",
        "--border-radius": "14px",
      } as React.CSSProperties
    }
    toastOptions={{
      classNames: {
        toast: "tempo-toast",
        title: "tempo-toast-title",
        icon: "tempo-toast-icon",
        closeButton: "tempo-toast-close",
      },
    }}
    {...props}
  />
);

export { Toaster };
