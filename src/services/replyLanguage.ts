// Reply language for chat and agent answers: English, Hindi or Hinglish. Code always stays in English.
export type ReplyLanguage = 'english' | 'hindi' | 'hinglish';
export const parseReplyLanguage = (v: unknown): ReplyLanguage => (v === 'hindi' || v === 'hinglish' ? v : 'english');
export function languageRule(lang: ReplyLanguage): string {
  if (lang === 'hindi') return '\n\nLanguage: write every explanation, summary and question in simple Hindi (Devanagari script). Keep code, file names, commands, error messages and technical terms like API, database or function in English.';
  if (lang === 'hinglish') return '\n\nLanguage: write explanations in Hinglish, the everyday mix of Hindi and English in Roman script (for example: "Maine login route mein validation add kar diya hai"). Keep code, file names, commands and technical terms in English.';
  return '';
}
