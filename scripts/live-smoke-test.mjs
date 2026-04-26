import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = resolve(root, 'build/index.js');
const key = process.env.DEEPL_API_KEY;

if (!key) {
  console.error('DEEPL_API_KEY is required for live tests.');
  process.exit(1);
}

const client = new Client({ name: 'deepl-live-smoke-test', version: '1.0.0' }, { capabilities: {} });
const transport = new StdioClientTransport({
  command: 'node',
  args: [serverPath],
  cwd: root,
  env: { ...process.env, DEEPL_API_KEY: key },
  stderr: 'pipe',
});

transport.stderr?.on('data', () => {});

function parseText(result) {
  const text = result.content?.[0]?.text ?? '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function call(name, args = {}, timeout = 60000) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
  return { isError: Boolean(result.isError), parsed: parseText(result) };
}

function assertOk(label, result) {
  if (result.isError) {
    throw new Error(`${label} failed: ${JSON.stringify(result.parsed)}`);
  }
}

function summarize(value) {
  if (Array.isArray(value)) return { count: value.length, sample: value.slice(0, 2).map(redactSensitiveFields) };
  if (value && typeof value === 'object') return redactSensitiveFields(value);
  return value;
}

function redactSensitiveFields(value) {
  if (Array.isArray(value)) return value.map(redactSensitiveFields);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, val]) => [
    key,
    ['document_key', 'token'].includes(key) ? '<redacted>' : redactSensitiveFields(val),
  ]));
}

const summary = {};
let createdGlossaryId;
let createdStyleId;

try {
  await client.connect(transport);

  const tools = await client.listTools();
  summary.tools = tools.tools.map(tool => tool.name);

  for (const [label, name, args] of [
    ['usage_before', 'get_usage', {}],
    ['source_languages', 'get_source_languages', {}],
    ['target_languages', 'get_target_languages', {}],
    ['translate_basic', 'translate_text', { text: 'Hello world!', target_lang: 'DE', source_lang: 'EN', show_billed_characters: true }],
    ['translate_batch', 'translate_text', { text: ['Good morning', 'Thank you'], target_lang: 'FR', source_lang: 'EN' }],
    ['translate_model_context', 'translate_text', { text: 'Apple', target_lang: 'DE', source_lang: 'EN', context: 'Technology company name in a product comparison.', model_type: 'prefer_quality_optimized', show_billed_characters: true }],
    ['translate_formality', 'translate_text', { text: 'Thank you for your help.', target_lang: 'DE', source_lang: 'EN', formality: 'prefer_more' }],
    ['translate_html_tags', 'translate_text', { text: '<p>Hello <strong>world</strong>.</p><p translate="no">Keep me</p>', target_lang: 'DE', source_lang: 'EN', tag_handling: 'html', tag_handling_version: 'v2', model_type: 'quality_optimized' }],
    ['translate_xml_tags', 'translate_text', { text: '<root><keep>Do not translate</keep><text>Hello world.</text></root>', target_lang: 'DE', source_lang: 'EN', tag_handling: 'xml', ignore_tags: ['keep'], outline_detection: false, splitting_tags: ['text'], model_type: 'prefer_quality_optimized' }],
    ['glossary_pairs', 'get_glossary_language_pairs', {}],
    ['languages_v3_translate_text', 'get_languages_v3', { product: 'translate_text' }],
    ['language_products_v3', 'get_language_products_v3', {}],
    ['translation_memories', 'list_translation_memories', { page_size: 10 }],
    ['style_rules_before', 'list_style_rules', { page_size: 10, detailed: true }],
    ['glossaries_before', 'list_glossaries', {}],
  ]) {
    const result = await call(name, args);
    assertOk(label, result);
    summary[label] = summarize(result.parsed);
  }

  const voiceSession = await call('request_voice_session', {
    source_media_content_type: 'audio/ogg;codecs=opus',
    source_language: 'en',
    source_language_mode: 'auto',
    target_languages: ['de'],
    message_format: 'json',
  });
  summary.request_voice_session = voiceSession.isError
    ? { expected_plan_or_feature_error: true, message: voiceSession.parsed }
    : summarize(voiceSession.parsed);

  const styleCreated = await call('create_style_rule', {
    name: `DeepL MCP Live Style Test ${Date.now()}`,
    language: 'en',
    custom_instructions: [{ label: 'Friendly tone', prompt: 'Use a friendly, clear tone.', source_language: 'en' }],
  });
  if (styleCreated.isError) {
    summary.create_style_rule = { expected_plan_or_feature_error: true, message: styleCreated.parsed };
  } else {
    createdStyleId = styleCreated.parsed.style_id;
    summary.create_style_rule = summarize(styleCreated.parsed);
    const gotStyle = await call('get_style_rule', { style_id: createdStyleId });
    assertOk('get_style_rule', gotStyle);
    summary.get_style_rule = summarize(gotStyle.parsed);
    const updatedStyle = await call('update_style_rule', { style_id: createdStyleId, name: `DeepL MCP Live Style Test Updated ${Date.now()}` });
    assertOk('update_style_rule', updatedStyle);
    summary.update_style_rule = summarize(updatedStyle.parsed);
  }

  const created = await call('create_glossary', {
    name: `DeepL MCP Live Test ${Date.now()}`,
    dictionaries: [{ source_lang: 'en', target_lang: 'de', entries: 'watch\tZeitmesser', entries_format: 'tsv' }],
  });
  assertOk('create_glossary', created);
  createdGlossaryId = created.parsed.glossary_id;
  summary.create_glossary = summarize(created.parsed);

  for (const [label, name, args] of [
    ['get_glossary', 'get_glossary', { glossary_id: createdGlossaryId }],
    ['get_glossary_entries', 'get_glossary_entries', { glossary_id: createdGlossaryId, source_lang: 'en', target_lang: 'de' }],
    ['translate_with_glossary', 'translate_text', { text: 'watch', source_lang: 'EN', target_lang: 'DE', glossary_id: createdGlossaryId }],
  ]) {
    const result = await call(name, args);
    assertOk(label, result);
    summary[label] = summarize(result.parsed);
  }

  const inputPath = '/tmp/deepl-mcp-live-input.txt';
  const outputPath = '/tmp/deepl-mcp-live-output-de.txt';
  writeFileSync(inputPath, 'Hello world. This document was translated by the DeepL MCP live test.\n');

  const upload = await call('upload_document', { file_path: inputPath, target_lang: 'DE', source_lang: 'EN' }, 120000);
  assertOk('upload_document', upload);
  summary.upload_document = summarize(upload.parsed);

  let status;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    status = await call('get_document_status', {
      document_id: upload.parsed.document_id,
      document_key: upload.parsed.document_key,
    });
    assertOk('get_document_status', status);
    if (status.parsed.status === 'done') break;
    if (status.parsed.status === 'error') throw new Error(`document translation failed: ${JSON.stringify(status.parsed)}`);
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  if (status.parsed.status !== 'done') throw new Error(`document translation timed out: ${JSON.stringify(status.parsed)}`);
  summary.document_status = summarize(status.parsed);

  const download = await call('download_document', {
    document_id: upload.parsed.document_id,
    document_key: upload.parsed.document_key,
    output_path: outputPath,
  }, 120000);
  assertOk('download_document', download);
  summary.download_document = summarize(download.parsed);
  summary.downloaded_document = { exists: existsSync(outputPath), bytes: existsSync(outputPath) ? statSync(outputPath).size : 0 };
  if (!summary.downloaded_document.exists || summary.downloaded_document.bytes === 0) {
    throw new Error('downloaded document missing or empty');
  }

  const rephrase = await call('rephrase_text', {
    text: 'I could relly use sum help with edits on thiss text !',
    target_lang: 'en-US',
    writing_style: 'prefer_business',
    tone: 'prefer_friendly',
  });
  summary.rephrase_text = rephrase.isError ? { expected_plan_error: true, message: rephrase.parsed } : summarize(rephrase.parsed);

  const usageAfter = await call('get_usage');
  assertOk('usage_after', usageAfter);
  summary.usage_after = summarize(usageAfter.parsed);
} finally {
  if (createdStyleId) {
    const deletedStyle = await call('delete_style_rule', { style_id: createdStyleId }).catch(error => ({ isError: true, parsed: String(error) }));
    summary.delete_style_rule = deletedStyle.isError ? { error: deletedStyle.parsed } : summarize(deletedStyle.parsed);
  }
  if (createdGlossaryId) {
    const deleted = await call('delete_glossary', { glossary_id: createdGlossaryId }).catch(error => ({ isError: true, parsed: String(error) }));
    summary.delete_glossary = deleted.isError ? { error: deleted.parsed } : summarize(deleted.parsed);
  }
  await client.close().catch(() => {});
}

console.log(JSON.stringify(summary, null, 2));
