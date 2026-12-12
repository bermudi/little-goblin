// Phone-width gate, shared by the shell and the chat (design/app.md →
// Mobile navigation): width-dependent chrome is gated in JSX on
// matchMedia, not CSS alone — navigation must not exist as hidden
// duplicates in a DOM that cannot use it.
import { useMediaQuery } from "./useMediaQuery.ts";

export const PHONE_QUERY = "(max-width: 720px)";

export function usePhoneWidth(): boolean {
	return useMediaQuery(PHONE_QUERY);
}
