// Registry of ModelSource adapters. A new provider is one adapter file plus one line here.
import claudeCode from './claude-code.js';
import antigravity from './antigravity.js';
import gemini from './gemini.js';

export const SOURCES = [claudeCode, antigravity, gemini];
