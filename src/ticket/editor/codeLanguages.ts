export type CodeLanguageOption = { value: string; label: string };

export const CODE_LANGUAGE_OPTIONS: readonly CodeLanguageOption[] = [
  { value: "text", label: "Plain text" },
  { value: "csharp", label: "C#" },
  { value: "cpp", label: "C++" },
  { value: "css", label: "CSS" },
  { value: "diff", label: "Diff" },
  { value: "go", label: "Go" },
  { value: "html", label: "HTML" },
  { value: "java", label: "Java" },
  { value: "javascript", label: "JavaScript" },
  { value: "json", label: "JSON" },
  { value: "kotlin", label: "Kotlin" },
  { value: "markdown", label: "Markdown" },
  { value: "php", label: "PHP" },
  { value: "powershell", label: "PowerShell" },
  { value: "python", label: "Python" },
  { value: "ruby", label: "Ruby" },
  { value: "rust", label: "Rust" },
  { value: "shell", label: "Shell" },
  { value: "sql", label: "SQL" },
  { value: "typescript", label: "TypeScript" },
  { value: "xml", label: "XML" },
  { value: "yaml", label: "YAML" },
];

export const CODE_LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  sh: "shell",
  bash: "shell",
};

const KNOWN_CODE_LANGUAGES = new Set(
  CODE_LANGUAGE_OPTIONS.map((option) => option.value.toLowerCase()),
);

/**
 * Language after the opening fence, before Enter. Only a plain word is a
 * language; aliases map to Jira/Prism ids, known Prism ids are lowercased,
 * unknown words are kept as typed, and a non-word suffix (for example `js!`)
 * leaves the language unset.
 */
export function codeFenceLanguage(rest: string): string | null {
  const word = rest.trim();
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(word)) return null;
  const lower = word.toLowerCase();
  if (lower in CODE_LANGUAGE_ALIASES) return CODE_LANGUAGE_ALIASES[lower] ?? lower;
  if (KNOWN_CODE_LANGUAGES.has(lower)) return lower;
  return word;
}
