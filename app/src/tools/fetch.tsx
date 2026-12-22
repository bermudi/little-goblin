// fetch — the URL, its outcome, and a capped preview of what the model
// was handed. The wire carries no HTTP status (the outcome is a shaped
// string, a structured refusal, or a PDF ref), so the summary is host +
// size, not "200".

import { Globe } from "lucide-react";
import { isHttpUrl } from "../url.ts";
import { Clip, ErrBox, PathChip } from './bits.tsx';
import { bytes } from "../opsShared.tsx";
import type { ToolView } from './bits.tsx';
import {
  clipHead,
  firstLine,
  fmtChars,
  hostOf,
  joinSummary,
  parseFetchText,
} from "./parse.ts";
import { fetchInputSchema, fetchOutputSchema } from "./schemas.ts";

export const fetchView: ToolView = {
  icon: <Globe size={12} strokeWidth={1.75} />,
  inputHint(input) {
    const p = fetchInputSchema.safeParse(input);
    return p.success ? hostOf(p.data.url) : null;
  },
  done(input, output) {
    const o = fetchOutputSchema.safeParse(output);
    if (!o.success) return null;
    const i = fetchInputSchema.safeParse(input);
    const url = i.success ? i.data.url : null;
    if (typeof o.data === "string") {
      const f = parseFetchText(o.data);
      const target = f.source ?? url;
      const meta = [
        f.title,
        fmtChars(f.chars),
        f.truncated ? "truncated — full text on disk" : null,
      ]
        .filter((s): s is string => s !== null && s !== "")
        .join(" · ");
      return {
        summary: joinSummary(hostOf(target), fmtChars(f.chars)),
        detail: (
          <div className="tool-body">
            {target !== null &&
              // Tool output is provider-shaped data — the shared
              // isHttpUrl decides what earns an anchor.
              (isHttpUrl(target) ? (
                <a
                  href={target}
                  target="_blank"
                  rel="noreferrer"
                  className="fetch-src"
                >
                  {target}
                </a>
              ) : (
                <span className="fetch-src">{target}</span>
              ))}
            {meta !== "" && <span className="tool-meta">{meta}</span>}
            <Clip text={clipHead(f.body, 3000)} />
          </div>
        ),
      };
    }
    if ("pdf" in o.data) {
      const pdf = o.data.pdf;
      return {
        summary: joinSummary(hostOf(pdf.url), `pdf ${bytes(pdf.size)}`),
        detail: (
          <div className="tool-body">
            {isHttpUrl(pdf.url) ? (
              <a
                href={pdf.url}
                target="_blank"
                rel="noreferrer"
                className="fetch-src"
              >
                {pdf.url}
              </a>
            ) : (
              <span className="fetch-src">{pdf.url}</span>
            )}
            <div className="meta-row">
              <PathChip path={pdf.path} />
              <span className="tool-meta">{bytes(pdf.size)}</span>
            </div>
          </div>
        ),
      };
    }
    return {
      summary: joinSummary(
        hostOf(url),
        `failed — ${o.data.kind ?? firstLine(o.data.error)}`,
      ),
      detail: (
        <div className="tool-body">
          <ErrBox text={o.data.error} />
        </div>
      ),
      failed: true,
    };
  },
};
