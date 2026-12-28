import { parseExact, unmark } from './exactJson';

/** Pretty prints JSON bodies for display; copy keeps the raw text */
function prettyPrintBody(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return null;
  }
  try {
    return unmark(JSON.stringify(parseExact(trimmed), null, 2));
  } catch {
    return null;
  }
}

export { prettyPrintBody };
