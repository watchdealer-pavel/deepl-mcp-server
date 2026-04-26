#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import axios, { AxiosInstance, AxiosError } from 'axios';
import FormData from 'form-data';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { z } from 'zod';

// --- Environment Variable Check ---
const API_KEY = process.env.DEEPL_API_KEY;
if (!API_KEY) {
  console.error('DEEPL_API_KEY environment variable is not set.');
  process.exit(1);
}

// Detect if using free or pro API based on key format
const IS_FREE_API = API_KEY.endsWith(':fx');
const BASE_URL = IS_FREE_API ? 'https://api-free.deepl.com' : 'https://api.deepl.com';

// --- Input Schemas (using Zod) ---
const TranslateTextInputSchema = z.object({
  text: z.union([z.string(), z.array(z.string())]).transform(val =>
    Array.isArray(val) ? val : [val]
  ),
  target_lang: z.string().describe('Target language code (e.g., DE, FR, ES, EN-US, EN-GB)'),
  source_lang: z.string().optional().describe('Source language code; auto-detected if omitted'),
  formality: z.enum(['default', 'more', 'less', 'prefer_more', 'prefer_less']).optional()
    .describe('Formality level (supported for DE, FR, IT, ES, NL, PL, PT, JA, RU)'),
  context: z.string().optional().describe('Additional context for better translation (not billed)'),
  preserve_formatting: z.boolean().optional().describe('Preserve original formatting'),
  glossary_id: z.string().optional().describe('Glossary ID for custom terminology'),
  split_sentences: z.enum(['0', '1', 'nonewlines']).optional()
    .describe('Sentence splitting: 0=none, 1=default, nonewlines=punctuation only'),
  show_billed_characters: z.boolean().optional().describe('Return billed character counts per translation'),
  model_type: z.enum(['quality_optimized', 'prefer_quality_optimized', 'latency_optimized']).optional()
    .describe('DeepL translation model selection'),
  tag_handling: z.enum(['html', 'xml']).optional().describe('Enable HTML or XML tag handling'),
  tag_handling_version: z.enum(['v1', 'v2']).optional().describe('Tag handling version'),
  outline_detection: z.boolean().optional().describe('Enable automatic XML outline detection'),
  non_splitting_tags: z.array(z.string()).optional().describe('XML tags that never split sentences'),
  splitting_tags: z.array(z.string()).optional().describe('XML tags that split sentences'),
  ignore_tags: z.array(z.string()).optional().describe('XML tags whose contents are not translated'),
  enable_beta_languages: z.boolean().optional().describe('Backward-compatible DeepL parameter; currently has no effect'),
  style_id: z.string().optional().describe('DeepL style rule list ID; uses quality_optimized models'),
  translation_memory_id: z.string().optional().describe('DeepL translation memory ID; uses quality_optimized models'),
  translation_memory_threshold: z.number().int().min(0).max(100).optional().describe('Translation memory match threshold, 0-100'),
  custom_instructions: z.union([z.string(), z.array(z.string())]).optional()
    .transform(val => typeof val === 'string' ? [val] : val)
    .describe('Custom translation instructions; uses quality_optimized models'),
});

const RephraseTextInputSchema = z.object({
  text: z.union([z.string(), z.array(z.string())]).transform(val =>
    Array.isArray(val) ? val : [val]
  ),
  target_lang: z.string().optional().describe('Target language for rephrasing (defaults to detected language)'),
  writing_style: z.enum([
    'simple', 'business', 'academic', 'casual', 'default',
    'prefer_simple', 'prefer_business', 'prefer_academic', 'prefer_casual'
  ]).optional().describe('DeepL Write writing style'),
  tone: z.enum([
    'enthusiastic', 'friendly', 'confident', 'diplomatic', 'default',
    'prefer_enthusiastic', 'prefer_friendly', 'prefer_confident', 'prefer_diplomatic'
  ]).optional().describe('DeepL Write tone'),
});

const GlossaryDictionarySchema = z.object({
  source_lang: z.string().describe('Source language code, usually lowercase for glossary APIs, e.g. en'),
  target_lang: z.string().describe('Target language code, usually lowercase for glossary APIs, e.g. de'),
  entries: z.string().describe('Glossary entries in TSV or CSV format'),
  entries_format: z.enum(['tsv', 'csv']).default('tsv').describe('Glossary entry format'),
});

const CreateGlossaryInputSchema = z.object({
  name: z.string().min(1),
  dictionaries: z.array(GlossaryDictionarySchema).min(1),
});

const GlossaryIdInputSchema = z.object({
  glossary_id: z.string().min(1),
});

const GlossaryEntriesInputSchema = GlossaryIdInputSchema.extend({
  source_lang: z.string().optional().describe('Dictionary source language for multilingual glossaries'),
  target_lang: z.string().optional().describe('Dictionary target language for multilingual glossaries'),
});


const V3LanguagesInputSchema = z.object({
  product: z.enum(['translate_text', 'translate_document', 'voice', 'write', 'glossary']).optional()
    .describe('DeepL product to retrieve supported languages for'),
});

const PaginationInputSchema = z.object({
  page: z.number().int().min(0).optional(),
  page_size: z.number().int().min(1).max(25).optional(),
});

const ListStyleRulesInputSchema = PaginationInputSchema.extend({
  detailed: z.boolean().optional(),
});

const StyleRuleIdInputSchema = z.object({
  style_id: z.string().min(1),
});

const CreateStyleRuleInputSchema = z.object({
  name: z.string().min(1),
  language: z.enum(['de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'zh']),
  configured_rules: z.record(z.string(), z.unknown()).optional(),
  custom_instructions: z.array(z.object({
    label: z.string().min(1),
    prompt: z.string().min(1),
    source_language: z.string().optional(),
  }).passthrough()).optional(),
});

const UpdateStyleRuleInputSchema = StyleRuleIdInputSchema.extend({
  name: z.string().min(1),
});


const VoiceSessionInputSchema = z.object({
  source_media_content_type: z.string().min(1).describe('Audio content type, e.g. audio/ogg;codecs=opus or audio/pcm;encoding=s16le;rate=16000'),
  target_languages: z.array(z.string()).min(1).max(5).describe('One to five target language codes'),
  source_language: z.string().optional().describe('Optional source language code'),
  source_language_mode: z.enum(['auto', 'manual']).optional().describe('Source language mode'),
  message_format: z.enum(['json', 'msgpack']).default('json').describe('WebSocket message format'),
});

const VoiceReconnectInputSchema = z.object({
  token: z.string().optional().describe('Latest ephemeral token obtained for the stream'),
});

const DocumentUploadInputSchema = z.object({
  file_path: z.string().min(1).describe('Local file path to upload for translation'),
  target_lang: z.string().describe('Target language code'),
  source_lang: z.string().optional().describe('Optional source language code'),
  glossary_id: z.string().optional().describe('Optional glossary ID'),
  model_type: z.enum(['quality_optimized', 'prefer_quality_optimized', 'latency_optimized']).optional(),
  output_format: z.string().optional().describe('Optional output format when supported, e.g. docx for PDF input'),
});

const DocumentStatusInputSchema = z.object({
  document_id: z.string().min(1),
  document_key: z.string().min(1),
});

const DocumentDownloadInputSchema = DocumentStatusInputSchema.extend({
  output_path: z.string().min(1).describe('Local path where the translated document should be saved'),
});

// --- DeepL API Response Types ---
interface DeepLTranslation {
  detected_source_language: string;
  text: string;
  billed_characters?: number;
  model_type_used?: string;
}

interface DeepLLanguage {
  language: string;
  name: string;
  supports_formality?: boolean;
}

interface DeepLUsage {
  character_count: number;
  character_limit: number;
}

interface DeepLRephrase {
  text: string;
  target_language?: string;
  detected_source_language?: string;
}

interface DeepLDocumentUpload {
  document_id: string;
  document_key: string;
}

interface DeepLDocumentStatus {
  document_id: string;
  status: 'queued' | 'translating' | 'done' | 'error';
  seconds_remaining?: number;
  billed_characters?: number;
  message?: string;
}

// --- Tool Definitions ---
const TOOLS = [
  {
    name: 'translate_text',
    description: 'Translates text using DeepL API with formality, context, glossary, next-gen model, style, translation memory, custom instructions, and HTML/XML tag-handling options.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Text or array of texts to translate, maximum 50 entries' },
        target_lang: { type: 'string', description: 'Target language code (e.g., DE, FR, ES, EN-US, EN-GB)' },
        source_lang: { type: 'string', description: 'Source language code; auto-detected if omitted' },
        formality: { type: 'string', enum: ['default', 'more', 'less', 'prefer_more', 'prefer_less'], description: 'Formality level' },
        context: { type: 'string', description: 'Additional context for better translation accuracy (not billed)' },
        preserve_formatting: { type: 'boolean', description: 'Preserve original formatting' },
        glossary_id: { type: 'string', description: 'Glossary ID for custom terminology (requires source_lang)' },
        split_sentences: { type: 'string', enum: ['0', '1', 'nonewlines'], description: 'Sentence splitting' },
        show_billed_characters: { type: 'boolean', description: 'Return billed character counts' },
        model_type: { type: 'string', enum: ['quality_optimized', 'prefer_quality_optimized', 'latency_optimized'], description: 'DeepL translation model selection' },
        tag_handling: { type: 'string', enum: ['html', 'xml'], description: 'Enable HTML or XML tag handling' },
        tag_handling_version: { type: 'string', enum: ['v1', 'v2'], description: 'Tag handling version' },
        outline_detection: { type: 'boolean', description: 'Enable XML outline detection' },
        non_splitting_tags: { type: 'array', items: { type: 'string' }, description: 'XML non-splitting tags' },
        splitting_tags: { type: 'array', items: { type: 'string' }, description: 'XML splitting tags' },
        ignore_tags: { type: 'array', items: { type: 'string' }, description: 'XML ignore tags' },
        enable_beta_languages: { type: 'boolean', description: 'Backward-compatible DeepL parameter; currently no effect' },
        style_id: { type: 'string', description: 'DeepL style rule list ID' },
        translation_memory_id: { type: 'string', description: 'DeepL translation memory ID' },
        translation_memory_threshold: { type: 'number', minimum: 0, maximum: 100, description: 'Translation memory threshold' },
        custom_instructions: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Custom translation instructions' },
      },
      required: ['text', 'target_lang'],
    },
  },
  {
    name: 'rephrase_text',
    description: 'Rephrases/improves text using DeepL Write API with optional writing style and tone.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Text or array of texts to rephrase/improve' },
        target_lang: { type: 'string', description: 'Target language for rephrasing, e.g. en-US' },
        writing_style: { type: 'string', enum: ['simple', 'business', 'academic', 'casual', 'default', 'prefer_simple', 'prefer_business', 'prefer_academic', 'prefer_casual'], description: 'DeepL Write writing style' },
        tone: { type: 'string', enum: ['enthusiastic', 'friendly', 'confident', 'diplomatic', 'default', 'prefer_enthusiastic', 'prefer_friendly', 'prefer_confident', 'prefer_diplomatic'], description: 'DeepL Write tone' },
      },
      required: ['text'],
    },
  },
  { name: 'get_source_languages', description: 'Retrieves all available source languages for translation.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_target_languages', description: 'Retrieves all available target languages for translation, including formality support info.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_usage', description: 'Retrieves current API usage statistics (character count and limits).', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_glossaries', description: 'Lists DeepL v3 glossaries.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_glossary', description: 'Gets DeepL v3 glossary metadata.', inputSchema: { type: 'object', properties: { glossary_id: { type: 'string' } }, required: ['glossary_id'] } },
  { name: 'get_glossary_entries', description: 'Gets entries for a DeepL v3 glossary. For multilingual glossaries, source_lang and target_lang select a dictionary.', inputSchema: { type: 'object', properties: { glossary_id: { type: 'string' }, source_lang: { type: 'string' }, target_lang: { type: 'string' } }, required: ['glossary_id'] } },
  { name: 'create_glossary', description: 'Creates a DeepL v3 glossary with one or more dictionaries.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, dictionaries: { type: 'array', items: { type: 'object', properties: { source_lang: { type: 'string' }, target_lang: { type: 'string' }, entries: { type: 'string' }, entries_format: { type: 'string', enum: ['tsv', 'csv'] } }, required: ['source_lang', 'target_lang', 'entries'] } } }, required: ['name', 'dictionaries'] } },
  { name: 'delete_glossary', description: 'Deletes a DeepL v3 glossary.', inputSchema: { type: 'object', properties: { glossary_id: { type: 'string' } }, required: ['glossary_id'] } },
  { name: 'get_glossary_language_pairs', description: 'Lists language pairs supported by DeepL glossaries.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_languages_v3', description: 'Retrieves DeepL v3 beta supported languages by product, with feature metadata.', inputSchema: { type: 'object', properties: { product: { type: 'string', enum: ['translate_text', 'translate_document', 'voice', 'write', 'glossary'] } } } },
  { name: 'get_language_products_v3', description: 'Retrieves DeepL v3 beta language products and product feature metadata.', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_translation_memories', description: 'Lists DeepL v3 translation memories available to the account.', inputSchema: { type: 'object', properties: { page: { type: 'number', minimum: 0 }, page_size: { type: 'number', minimum: 1, maximum: 25 } } } },
  { name: 'list_style_rules', description: 'Lists DeepL v3 style rule lists, optionally detailed.', inputSchema: { type: 'object', properties: { page: { type: 'number', minimum: 0 }, page_size: { type: 'number', minimum: 1, maximum: 25 }, detailed: { type: 'boolean' } } } },
  { name: 'get_style_rule', description: 'Gets a DeepL v3 style rule list by style_id.', inputSchema: { type: 'object', properties: { style_id: { type: 'string' } }, required: ['style_id'] } },
  { name: 'create_style_rule', description: 'Creates a DeepL v3 style rule list.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, language: { type: 'string', enum: ['de', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'zh'] }, configured_rules: { type: 'object' }, custom_instructions: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, prompt: { type: 'string' }, source_language: { type: 'string' } }, required: ['label', 'prompt'] } } }, required: ['name', 'language'] } },
  { name: 'update_style_rule', description: 'Updates a DeepL v3 style rule list name.', inputSchema: { type: 'object', properties: { style_id: { type: 'string' }, name: { type: 'string' } }, required: ['style_id', 'name'] } },
  { name: 'delete_style_rule', description: 'Deletes a DeepL v3 style rule list.', inputSchema: { type: 'object', properties: { style_id: { type: 'string' } }, required: ['style_id'] } },
  { name: 'request_voice_session', description: 'Requests a DeepL Voice real-time WebSocket session and ephemeral token. Streaming itself is handled by the returned WebSocket URL.', inputSchema: { type: 'object', properties: { source_media_content_type: { type: 'string' }, source_language: { type: 'string' }, source_language_mode: { type: 'string', enum: ['auto', 'manual'] }, target_languages: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 }, message_format: { type: 'string', enum: ['json', 'msgpack'] } }, required: ['source_media_content_type', 'target_languages'] } },
  { name: 'reconnect_voice_session', description: 'Gets a new DeepL Voice real-time WebSocket URL/token, optionally using the latest stream token.', inputSchema: { type: 'object', properties: { token: { type: 'string' } } } },
  { name: 'upload_document', description: 'Uploads a local document file for DeepL document translation and returns document_id/document_key.', inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, target_lang: { type: 'string' }, source_lang: { type: 'string' }, glossary_id: { type: 'string' }, model_type: { type: 'string', enum: ['quality_optimized', 'prefer_quality_optimized', 'latency_optimized'] }, output_format: { type: 'string' } }, required: ['file_path', 'target_lang'] } },
  { name: 'get_document_status', description: 'Checks DeepL document translation status.', inputSchema: { type: 'object', properties: { document_id: { type: 'string' }, document_key: { type: 'string' } }, required: ['document_id', 'document_key'] } },
  { name: 'download_document', description: 'Downloads a completed translated document to a local output path.', inputSchema: { type: 'object', properties: { document_id: { type: 'string' }, document_key: { type: 'string' }, output_path: { type: 'string' } }, required: ['document_id', 'document_key', 'output_path'] } },
];

// --- DeepL Server Class ---
class DeepLServer {
  private server: Server;
  private axiosInstance: AxiosInstance;

  constructor() {
    this.server = new Server(
      { name: 'deepl-mcp-server', version: '0.5.0' },
      { capabilities: { tools: {} } }
    );

    this.axiosInstance = axios.create({
      baseURL: BASE_URL,
      headers: { Authorization: `DeepL-Auth-Key ${API_KEY}` },
      timeout: 60000,
    });

    this.setupToolHandlers();

    this.server.onerror = (error) => console.error('[MCP Server Error]', error);
    process.on('SIGINT', async () => {
      console.error('Received SIGINT, shutting down server...');
      await this.server.close();
      process.exit(0);
    });
    process.on('SIGTERM', async () => {
      console.error('Received SIGTERM, shutting down server...');
      await this.server.close();
      process.exit(0);
    });
  }

  private setupToolHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        const { name, arguments: args } = request.params;
        switch (name) {
          case 'translate_text': return await this.translateText(args);
          case 'rephrase_text': return await this.rephraseText(args);
          case 'get_source_languages': return await this.getLanguages('source');
          case 'get_target_languages': return await this.getLanguages('target');
          case 'get_usage': return await this.getUsage();
          case 'list_glossaries': return await this.listGlossaries();
          case 'get_glossary': return await this.getGlossary(args);
          case 'get_glossary_entries': return await this.getGlossaryEntries(args);
          case 'create_glossary': return await this.createGlossary(args);
          case 'delete_glossary': return await this.deleteGlossary(args);
          case 'get_glossary_language_pairs': return await this.getGlossaryLanguagePairs();
          case 'get_languages_v3': return await this.getLanguagesV3(args);
          case 'get_language_products_v3': return await this.getLanguageProductsV3();
          case 'list_translation_memories': return await this.listTranslationMemories(args);
          case 'list_style_rules': return await this.listStyleRules(args);
          case 'get_style_rule': return await this.getStyleRule(args);
          case 'create_style_rule': return await this.createStyleRule(args);
          case 'update_style_rule': return await this.updateStyleRule(args);
          case 'delete_style_rule': return await this.deleteStyleRule(args);
          case 'request_voice_session': return await this.requestVoiceSession(args);
          case 'reconnect_voice_session': return await this.reconnectVoiceSession(args);
          case 'upload_document': return await this.uploadDocument(args);
          case 'get_document_status': return await this.getDocumentStatus(args);
          case 'download_document': return await this.downloadDocument(args);
          default: throw new McpError(ErrorCode.MethodNotFound, `Tool '${name}' not found.`);
        }
      } catch (error) {
        return this.handleError(error);
      }
    });
  }

  private textResponse(data: unknown) {
    return { content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
  }

  private async translateText(args: unknown) {
    const validated = TranslateTextInputSchema.parse(args);
    if (validated.text.length > 50) {
      throw new McpError(ErrorCode.InvalidParams, 'DeepL supports a maximum of 50 text entries per translate_text request');
    }
    if (validated.glossary_id && !validated.source_lang) {
      throw new McpError(ErrorCode.InvalidParams, 'source_lang is required when using glossary_id');
    }
    if ((validated.style_id || validated.translation_memory_id || validated.custom_instructions) && validated.model_type === 'latency_optimized') {
      throw new McpError(ErrorCode.InvalidParams, 'style_id, translation_memory_id, and custom_instructions cannot be combined with model_type latency_optimized');
    }

    const requestBody: Record<string, unknown> = { text: validated.text, target_lang: validated.target_lang };
    this.copyDefined(requestBody, validated, [
      'source_lang', 'formality', 'context', 'preserve_formatting', 'glossary_id', 'split_sentences',
      'show_billed_characters', 'model_type', 'tag_handling', 'tag_handling_version', 'outline_detection',
      'non_splitting_tags', 'splitting_tags', 'ignore_tags', 'enable_beta_languages', 'style_id',
      'translation_memory_id', 'translation_memory_threshold', 'custom_instructions'
    ]);

    const response = await this.axiosInstance.post<{ translations: DeepLTranslation[] }>('/v2/translate', requestBody);
    return this.textResponse(response.data.translations);
  }

  private async rephraseText(args: unknown) {
    const validated = RephraseTextInputSchema.parse(args);
    const requestBody: Record<string, unknown> = { text: validated.text };
    this.copyDefined(requestBody, validated, ['target_lang', 'writing_style', 'tone']);

    try {
      const response = await this.axiosInstance.post<{ improvements: DeepLRephrase[] }>('/v2/write/rephrase', requestBody);
      return this.textResponse(response.data);
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 403) {
        return { content: [{ type: 'text' as const, text: 'DeepL Write/Rephrase feature is not available on your current plan. This feature requires a DeepL Pro subscription.' }], isError: true };
      }
      throw error;
    }
  }

  private async getLanguages(type: 'source' | 'target') {
    const response = await this.axiosInstance.get<DeepLLanguage[]>('/v2/languages', { params: { type } });
    const formatted = response.data.map(lang => ({
      code: lang.language,
      name: lang.name,
      ...(type === 'target' && lang.supports_formality !== undefined && { supports_formality: lang.supports_formality }),
    }));
    return this.textResponse(formatted);
  }

  private async getUsage() {
    const response = await this.axiosInstance.get<DeepLUsage>('/v2/usage');
    const usage = response.data;
    const percentUsed = usage.character_limit > 0 ? ((usage.character_count / usage.character_limit) * 100).toFixed(2) : '0.00';
    return this.textResponse({
      character_count: usage.character_count,
      character_limit: usage.character_limit,
      characters_remaining: usage.character_limit - usage.character_count,
      percent_used: `${percentUsed}%`,
      api_type: IS_FREE_API ? 'Free' : 'Pro',
    });
  }

  private async listGlossaries() {
    const response = await this.axiosInstance.get('/v3/glossaries');
    return this.textResponse(response.data);
  }

  private async getGlossary(args: unknown) {
    const { glossary_id } = GlossaryIdInputSchema.parse(args);
    const response = await this.axiosInstance.get(`/v3/glossaries/${encodeURIComponent(glossary_id)}`);
    return this.textResponse(response.data);
  }

  private async getGlossaryEntries(args: unknown) {
    const validated = GlossaryEntriesInputSchema.parse(args);
    const params: Record<string, string> = {};
    if (validated.source_lang) params.source_lang = validated.source_lang;
    if (validated.target_lang) params.target_lang = validated.target_lang;
    const response = await this.axiosInstance.get(`/v3/glossaries/${encodeURIComponent(validated.glossary_id)}/entries`, {
      params,
      headers: { Accept: 'text/tab-separated-values' },
      responseType: 'text',
    });
    return this.textResponse(response.data);
  }

  private async createGlossary(args: unknown) {
    const validated = CreateGlossaryInputSchema.parse(args);
    const response = await this.axiosInstance.post('/v3/glossaries', validated);
    return this.textResponse(response.data);
  }

  private async deleteGlossary(args: unknown) {
    const { glossary_id } = GlossaryIdInputSchema.parse(args);
    await this.axiosInstance.delete(`/v3/glossaries/${encodeURIComponent(glossary_id)}`);
    return this.textResponse({ deleted: true, glossary_id });
  }

  private async getGlossaryLanguagePairs() {
    const response = await this.axiosInstance.get('/v2/glossary-language-pairs');
    return this.textResponse(response.data);
  }

  private async getLanguagesV3(args: unknown) {
    const validated = V3LanguagesInputSchema.parse(args ?? {});
    const response = await this.axiosInstance.get('/v3/languages', { params: validated });
    return this.textResponse(response.data);
  }

  private async getLanguageProductsV3() {
    const response = await this.axiosInstance.get('/v3/languages/products');
    return this.textResponse(response.data);
  }

  private async listTranslationMemories(args: unknown) {
    const validated = PaginationInputSchema.parse(args ?? {});
    const response = await this.axiosInstance.get('/v3/translation_memories', { params: validated });
    return this.textResponse(response.data);
  }

  private async listStyleRules(args: unknown) {
    const validated = ListStyleRulesInputSchema.parse(args ?? {});
    const response = await this.axiosInstance.get('/v3/style_rules', { params: validated });
    return this.textResponse(response.data);
  }

  private async getStyleRule(args: unknown) {
    const { style_id } = StyleRuleIdInputSchema.parse(args);
    const response = await this.axiosInstance.get(`/v3/style_rules/${encodeURIComponent(style_id)}`);
    return this.textResponse(response.data);
  }

  private async createStyleRule(args: unknown) {
    const validated = CreateStyleRuleInputSchema.parse(args);
    const response = await this.axiosInstance.post('/v3/style_rules', validated);
    return this.textResponse(response.data);
  }

  private async updateStyleRule(args: unknown) {
    const validated = UpdateStyleRuleInputSchema.parse(args);
    const response = await this.axiosInstance.patch(`/v3/style_rules/${encodeURIComponent(validated.style_id)}`, { name: validated.name });
    return this.textResponse(response.data);
  }

  private async deleteStyleRule(args: unknown) {
    const { style_id } = StyleRuleIdInputSchema.parse(args);
    await this.axiosInstance.delete(`/v3/style_rules/${encodeURIComponent(style_id)}`);
    return this.textResponse({ deleted: true, style_id });
  }

  private async requestVoiceSession(args: unknown) {
    const validated = VoiceSessionInputSchema.parse(args);
    const response = await this.axiosInstance.post('/v3/voice/realtime', validated);
    return this.textResponse(this.redactVoiceToken(response.data));
  }

  private async reconnectVoiceSession(args: unknown) {
    const validated = VoiceReconnectInputSchema.parse(args ?? {});
    const response = await this.axiosInstance.get('/v3/voice/realtime', { params: validated });
    return this.textResponse(this.redactVoiceToken(response.data));
  }

  private redactVoiceToken(data: unknown) {
    if (data && typeof data === 'object' && 'token' in data) {
      return { ...(data as Record<string, unknown>), token: '<redacted: one-time ephemeral voice token>' };
    }
    return data;
  }

  private async uploadDocument(args: unknown) {
    const validated = DocumentUploadInputSchema.parse(args);
    const filePath = resolve(validated.file_path);
    if (!existsSync(filePath)) {
      throw new McpError(ErrorCode.InvalidParams, `File not found: ${filePath}`);
    }

    const form = new FormData();
    form.append('file', createReadStream(filePath), basename(filePath));
    form.append('target_lang', validated.target_lang);
    if (validated.source_lang) form.append('source_lang', validated.source_lang);
    if (validated.glossary_id) form.append('glossary_id', validated.glossary_id);
    if (validated.model_type) form.append('model_type', validated.model_type);
    if (validated.output_format) form.append('output_format', validated.output_format);

    const response = await this.axiosInstance.post<DeepLDocumentUpload>('/v2/document', form, {
      headers: form.getHeaders(),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });
    return this.textResponse(response.data);
  }

  private async getDocumentStatus(args: unknown) {
    const validated = DocumentStatusInputSchema.parse(args);
    const response = await this.axiosInstance.post<DeepLDocumentStatus>(
      `/v2/document/${encodeURIComponent(validated.document_id)}`,
      { document_key: validated.document_key }
    );
    return this.textResponse(response.data);
  }

  private async downloadDocument(args: unknown) {
    const validated = DocumentDownloadInputSchema.parse(args);
    const outputPath = resolve(validated.output_path);
    mkdirSync(dirname(outputPath), { recursive: true });

    const response = await this.axiosInstance.post<ArrayBuffer>(
      `/v2/document/${encodeURIComponent(validated.document_id)}/result`,
      { document_key: validated.document_key },
      { responseType: 'arraybuffer' }
    );

    const { writeFileSync } = await import('node:fs');
    const bytes = Buffer.from(response.data);
    writeFileSync(outputPath, bytes);
    return this.textResponse({ output_path: outputPath, bytes: bytes.length });
  }

  private copyDefined(target: Record<string, unknown>, source: Record<string, unknown>, keys: string[]) {
    for (const key of keys) {
      if (source[key] !== undefined) target[key] = source[key];
    }
  }

  // --- Error Handling ---
  private handleError(error: unknown) {
    let errorMessage: string;
    let errorCode = ErrorCode.InternalError;

    if (error instanceof McpError) {
      throw error;
    } else if (error instanceof z.ZodError) {
      errorCode = ErrorCode.InvalidParams;
      errorMessage = `Validation error: ${error.issues.map((e: z.ZodIssue) => `${e.path.join('.')}: ${e.message}`).join(', ')}`;
    } else if (axios.isAxiosError(error)) {
      const axiosError = error as AxiosError<{ message?: string }>;
      const status = axiosError.response?.status;
      const message = axiosError.response?.data?.message || axiosError.message;

      if (status === 400) errorCode = ErrorCode.InvalidParams;
      else if (status === 401 || status === 403) errorCode = ErrorCode.InvalidRequest;
      else if (status === 429) errorCode = ErrorCode.InvalidRequest;
      else if (status === 456) errorCode = ErrorCode.InvalidRequest; // Quota exceeded

      const statusText = status ? ` (${status})` : '';
      errorMessage = `DeepL API error${statusText}: ${message}`;

      if (status === 456) {
        errorMessage = 'DeepL API quota exceeded. Please check your usage limits.';
      } else if (status === 429) {
        errorMessage = 'DeepL API rate limit exceeded. Please try again later.';
      }
    } else {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    console.error('[Tool Error]', errorMessage);

    return {
      content: [{ type: 'text' as const, text: `Error: ${errorMessage}` }],
      isError: true,
      _meta: { errorCode },
    };
  }

  // --- Server Start ---
  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error(`DeepL MCP Server v0.5.0 started (${IS_FREE_API ? 'Free' : 'Pro'} API)`);
  }
}

// --- Initialize and Run ---
const server = new DeepLServer();
server.run().catch(error => {
  console.error('Failed to start DeepL MCP Server:', error);
  process.exit(1);
});
