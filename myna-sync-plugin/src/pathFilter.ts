import type { PathFilterSyntaxType } from "./baseTypes";

export interface CompiledPatternResult {
  regex?: RegExp;
  error?: string;
  isCommentOrEmpty?: boolean;
}

export interface PatternValidationError {
  line: number;
  pattern: string;
  error: string;
}

/**
 * Normalizes Windows-style backslashes and leading `./` to POSIX vault paths.
 */
export function normalizeFilterPath(path: string): string {
  let normalized = path.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compiles a `.gitignore`-style glob pattern into a Unicode-aware RegExp.
 * Supports `*`, `**`, `?`, `[abc]` character classes, trailing `/` for
 * directories, and leading `/` (or embedded `/`) anchored to the vault root.
 */
export function compileGlobToRegex(rawPattern: string): RegExp {
  let pattern = normalizeFilterPath(rawPattern.trim());
  if (pattern === "") {
    throw new Error("Empty glob pattern");
  }

  const isDirPattern = pattern.endsWith("/");
  if (isDirPattern) {
    pattern = pattern.slice(0, -1);
    if (pattern === "") {
      throw new Error("Pattern '/' matches nothing; use '**' to match all");
    }
  }

  const hasLeadingSlash = pattern.startsWith("/");
  if (hasLeadingSlash) {
    pattern = pattern.slice(1);
  }

  // In .gitignore semantics, a pattern containing `/` (other than a trailing `/`)
  // or starting with `/` is anchored to the vault root.
  const isAnchored = hasLeadingSlash || pattern.includes("/");

  let regexBody = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const prevIsSlash = i === 0 || pattern[i - 1] === "/";
        const nextIsSlash = i + 2 === pattern.length || pattern[i + 2] === "/";
        if (prevIsSlash && nextIsSlash) {
          if (i + 2 < pattern.length && pattern[i + 2] === "/") {
            // `**/` matches zero or more directory segments
            regexBody += "(?:.+/)?";
            i += 3;
            continue;
          }
          // trailing `**` (after `/` or at start)
          regexBody += ".*";
          i += 2;
          continue;
        }
        regexBody += ".*";
        i += 2;
        continue;
      }
      regexBody += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regexBody += "[^/]";
      i += 1;
      continue;
    }

    if (ch === "[") {
      const closeIdx = pattern.indexOf("]", i + 1);
      if (closeIdx === -1) {
        throw new Error("Unclosed character class '['");
      }
      const inner = pattern.slice(i + 1, closeIdx);
      if (inner.length === 0) {
        throw new Error("Empty character class '[]'");
      }
      const negated = inner.startsWith("!") || inner.startsWith("^");
      const classBody = negated ? `^${inner.slice(1)}` : inner;
      regexBody += `[${classBody}]`;
      i = closeIdx + 1;
      continue;
    }

    if (ch === "]") {
      throw new Error("Unmatched closing bracket ']'");
    }

    regexBody += escapeRegexChar(ch);
    i += 1;
  }

  const prefix = isAnchored ? "^" : "(?:^|/)";
  const suffix = isDirPattern ? "(?:/.*)?$" : "$";
  return new RegExp(`${prefix}${regexBody}${suffix}`, "u");
}

/**
 * Compiles a single path filter line according to `syntax`, supporting
 * `#` comments in glob mode and explicit `re:<expr>` regex opt-in.
 * Never throws; invalid patterns return `{ error }`.
 */
export function compilePathPattern(
  rawLine: string,
  syntax: PathFilterSyntaxType
): CompiledPatternResult {
  const trimmed = rawLine.trim();
  if (trimmed === "") {
    return { isCommentOrEmpty: true };
  }
  if (syntax === "glob" && trimmed.startsWith("#")) {
    return { isCommentOrEmpty: true };
  }

  if (trimmed.startsWith("re:")) {
    const expr = trimmed.slice(3);
    if (expr.trim() === "") {
      return { error: "Empty regex after 're:'" };
    }
    try {
      return { regex: new RegExp(expr, "u") };
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (syntax === "regex") {
    try {
      return { regex: new RegExp(trimmed, "u") };
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  try {
    return { regex: compileGlobToRegex(trimmed) };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Validates a list of path patterns and returns any syntax errors with
 * 1-based line numbers.
 */
export function validatePathPatterns(
  patterns: readonly string[],
  syntax: PathFilterSyntaxType
): PatternValidationError[] {
  const errors: PatternValidationError[] = [];
  for (let i = 0; i < patterns.length; i++) {
    const line = patterns[i];
    const res = compilePathPattern(line, syntax);
    if (res.error !== undefined) {
      errors.push({
        line: i + 1,
        pattern: line,
        error: res.error,
      });
    }
  }
  return errors;
}

/**
 * Compiles all valid patterns in a list, safely skipping invalid ones so
 * background sync never crashes on a malformed user pattern.
 */
export function compilePathMatcherList(
  patterns: readonly string[],
  syntax: PathFilterSyntaxType
): RegExp[] {
  const compiled: RegExp[] = [];
  for (const line of patterns) {
    const res = compilePathPattern(line, syntax);
    if (res.regex !== undefined) {
      compiled.push(res.regex);
    }
  }
  return compiled;
}

/**
 * Tests a normalized vault path against precompiled matchers.
 */
export function matchesAnyCompiledPattern(
  key: string,
  compiled: readonly RegExp[]
): boolean {
  if (compiled.length === 0) return false;
  const normalized = normalizeFilterPath(key);
  for (const re of compiled) {
    if (re.test(normalized)) {
      return true;
    }
  }
  return false;
}
