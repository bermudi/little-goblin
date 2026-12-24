// read_file — path chip, line/byte counts, and a capped preview of the
// numbered content the model received.

import { FileText } from "lucide-react";
import { Clip, ErrBox, PathChip } from './bits.tsx';
import { bytes } from "../opsShared.tsx";
import type { ToolView } from './bits.tsx';
import { readInputSchema, readOutputSchema } from "./schemas.ts";
import {
  byteLen,
  clipHead,
  firstLine,
  joinSummary,
} from "./parse.ts";

export const readView: ToolView = {
  icon: <FileText size={12} strokeWidth={1.75} />,
  inputHint(input) {
    const p = readInputSchema.safeParse(input);
    return p.success ? p.data.path : null;
  },
  done(input, output) {
    const o = readOutputSchema.safeParse(output);
    if (!o.success) return null;
    const i = readInputSchema.safeParse(input);
    const path = i.success ? i.data.path : null;
    if ("error" in o.data) {
      return {
        summary: joinSummary(path, `failed — ${firstLine(o.data.error)}`),
        detail: (
          <div className="tool-body">
            <ErrBox text={o.data.error} />
          </div>
        ),
        failed: true,
      };
    }
    const { content, lines, shown } = o.data;
    const unit = lines === 1 ? "line" : "lines";
    const span =
      shown === lines ? `${lines} ${unit}` : `${shown} of ${lines} ${unit}`;
    return {
      summary: joinSummary(path, span),
      detail: (
        <div className="tool-body">
          <div className="meta-row">
            <PathChip path={path ?? "(unknown path)"} />
            <span className="tool-meta">
              {span} · {bytes(byteLen(content))}
            </span>
          </div>
          {content !== "" && <Clip text={clipHead(content, 4000)} />}
        </div>
      ),
    };
  },
};
