const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createInterface } = require('node:readline/promises');

const { readFileSync, existsSync } = require('node:fs');
const folderFile = path.join(__dirname, 'download-folder.txt');
const folder = existsSync(folderFile) ? path.resolve(readFileSync(folderFile, 'utf8').trim()) : path.join(__dirname, '下载文件');
const configPath = path.join(__dirname, '配置.json');
const statePath = path.join(__dirname, '上传记录.json');
const limit = 200 * 1024 * 1024;

async function save(file, value) {
  const temporary = file + '.tmp';
  await fs.writeFile(temporary, JSON.stringify(value, null, 2));
  await fs.rename(temporary, file);
}

async function api(method, body, timeout = 30_000) {
  const response = await fetch('https://ima.qq.com/openapi/wiki/v1/' + method, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: {
      'content-type': 'application/json',
      'ima-openapi-clientid': process.env.IMA_PDF_CLIENT_ID,
      'ima-openapi-apikey': process.env.IMA_PDF_API_KEY,
      'ima-openapi-ctx': 'skill_version=1.1.7',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error(method + ' HTTP ' + response.status);
  const result = await response.json();
  if (result.code !== 0 || !result.data) {
    const error = Error(method + ' ima 错误代码 ' + result.code + (result.msg ? '，' + result.msg : ''));
    error.imaCode = result.code;
    throw error;
  }
  return result.data;
}

async function verifyMedia(mediaId) {
  try {
    const info = await api('get_media_info', { media_id: mediaId }, 5000);
    return info.url_info?.url ? { available: true } : { available: false };
  } catch (error) {
    return { available: false, code: error.imaCode };
  }
}

const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function hasDocumentType(data, extension) {
  if (extension === '.pdf') return data.subarray(0, 1024).includes(Buffer.from('%PDF-'));
  if (extension !== '.docx' || data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) return false;
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0 || end + 22 > data.length || end + 22 + data.readUInt16LE(end + 20) !== data.length) return false;
  let entry = data.readUInt32LE(end + 16);
  const directoryEnd = entry + data.readUInt32LE(end + 12);
  if (directoryEnd > end) return false;
  const required = new Set(['[Content_Types].xml', 'word/document.xml']);
  while (entry + 46 <= directoryEnd && data.readUInt32LE(entry) === 0x02014b50) {
    const nameLength = data.readUInt16LE(entry + 28);
    const next = entry + 46 + nameLength + data.readUInt16LE(entry + 30) + data.readUInt16LE(entry + 32);
    if (next > directoryEnd) return false;
    required.delete(data.toString('utf8', entry + 46, entry + 46 + nameLength));
    entry = next;
  }
  return entry === directoryEnd && required.size === 0;
}

async function putFile(data, credential, contentType) {
  const host = credential.bucket_name + '.cos.' + credential.region + '.myqcloud.com';
  if (!/^[a-z0-9-]+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(host)) {
    throw Error('腾讯云存储地址无效');
  }
  const object = credential.cos_key;
  const keyTime = credential.start_time + ';' + credential.expired_time;
  const hmac = (key, value) => crypto.createHmac('sha1', key).update(value).digest('hex');
  const canonical = 'put\n/' + object + '\n\ncontent-length=' + data.length + '&host=' + host + '\n';
  const checksum = crypto.createHash('sha1').update(canonical).digest('hex');
  const signature = hmac(hmac(credential.secret_key, keyTime), 'sha1\n' + keyTime + '\n' + checksum + '\n');
  const authorization = [
    'q-sign-algorithm=sha1', 'q-ak=' + credential.secret_id, 'q-sign-time=' + keyTime,
    'q-key-time=' + keyTime, 'q-header-list=content-length;host', 'q-url-param-list=',
    'q-signature=' + signature,
  ].join('&');
  const response = await fetch('https://' + host + '/' + object.split('/').map(encodeURIComponent).join('/'), {
    method: 'PUT',
    redirect: 'error',
    signal: AbortSignal.timeout(300_000),
    headers: {
      'content-length': String(data.length),
      'content-type': contentType,
      'x-cos-security-token': credential.token,
      authorization,
    },
    body: data,
  });
  if (!response.ok) throw Error('腾讯云上传 HTTP ' + response.status);
  await response.body?.cancel();
}

async function pdfFiles(extension = '.pdf') {
  const entries = await fs.readdir(folder, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== extension) continue;
    const file = path.join(folder, entry.name);
    const stat = await fs.stat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat) {
      const id = JSON.stringify([entry.name, stat.size, stat.mtimeMs, stat.birthtimeMs]);
      files.push({ id, file, name: entry.name, stat });
    }
  }
  return files;
}

async function setup() {
  const bases = [];
  let cursor = '';
  do {
    const page = await api('get_addable_knowledge_base_list', { cursor, limit: 50 });
    bases.push(...page.addable_knowledge_base_list);
    if (page.is_end || !page.next_cursor || page.next_cursor === cursor) break;
    cursor = page.next_cursor;
  } while (true);
  if (!bases.length) throw Error('当前账号没有可写入的知识库');
  bases.forEach((base, index) => console.log((index + 1) + '. ' + base.name + ' [' + base.id + ']'));
  const input = createInterface({ input: process.stdin, output: process.stdout });
  let base;
  try {
    while (!base) {
      const choice = (await input.question('输入知识库序号、名称或 ID：')).trim();
      if (!choice) throw Error('未选择知识库');
      const id = choice.replace(/^\[(.+)\]$/, '$1');
      base = /^\d+$/.test(choice) ? bases[Number(choice) - 1] : bases.find(item => item.id === id);
      if (!base) {
        const matches = bases.filter(item => item.name === choice);
        if (matches.length === 1) [base] = matches;
      }
      if (!base) console.log('未匹配到唯一知识库，请输入列表中的序号。');
    }
  } finally {
    input.close();
  }
  if (!base) throw Error('知识库序号无效');
  try {
    await fs.access(statePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await save(statePath, Object.fromEntries((await pdfFiles()).map(file => [file.id, { done: true }])));
  }
  await save(configPath, { id: base.id, name: base.name });
  console.log('目标知识库：' + base.name + '\n下载目录：' + folder);
}

async function upload(file, base, state) {
  const extension = path.extname(file.name).toLowerCase();
  if (extension !== '.pdf' && extension !== '.docx') throw Error('仅支持 PDF 和 DOCX');
  const mediaType = extension === '.docx' ? 3 : 1;
  const contentType = extension === '.docx' ? docxMime : 'application/pdf';
  const record = state[file.id] ?? {};
  const target = { knowledge_base_id: record.base ?? base.id };
  if (!record.registration) {
    if (!file.stat.size || file.stat.size > limit) throw Error('文件大小超出支持范围');
    const data = await fs.readFile(file.file);
    const after = await fs.stat(file.file);
    if (after.size !== file.stat.size || after.mtimeMs !== file.stat.mtimeMs || data.length !== file.stat.size) {
      throw Error('文件仍在变化，稍后重试');
    }
    if (!hasDocumentType(data, extension)) {
      state[file.id] = { done: true };
      await save(statePath, state);
      console.log('跳过，文件内容与格式不符：' + file.name);
      return;
    }
    const nameTaken = async name => {
      const result = await api('check_repeated_names', { ...target, params: [{ name, media_type: mediaType }] });
      if (typeof result.results?.[0]?.is_repeated !== 'boolean') throw Error('ima 同名检查返回异常');
      return result.results[0].is_repeated;
    };
    let name = file.name;
    if (await nameTaken(name)) {
      name = path.parse(name).name + '-' + crypto.randomUUID().slice(0, 8) + extension;
      if (await nameTaken(name)) throw Error('ima 中存在同名文件');
    }
    const created = await api('create_media', {
      ...target, file_name: name, file_size: data.length, content_type: contentType, file_ext: extension.slice(1),
    });
    if (!created.media_id || !created.cos_credential?.cos_key) throw Error('ima 未返回上传信息');
    await putFile(data, created.cos_credential, contentType);
    record.base = target.knowledge_base_id;
    record.registration = {
      ...target, media_type: mediaType, media_id: created.media_id, title: name,
      file_info: { cos_key: created.cos_credential.cos_key, file_size: data.length, file_name: name,
        last_modify_time: Math.floor(file.stat.mtimeMs / 1000) },
    };
    state[file.id] = record;
    await save(statePath, state);
  }
  const added = await api('add_knowledge', record.registration);
  if (!added.media_id) throw Error('ima 未返回条目 ID');
  state[file.id] = { done: true, mediaId: added.media_id, base: target.knowledge_base_id };
  await save(statePath, state);
  console.log('已提交至 ima：' + file.name + '，条目 ID ' + added.media_id);
}

async function watch() {
  const base = JSON.parse(await fs.readFile(configPath, 'utf8'));
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  console.log('监听中：' + folder + '\n目标知识库：' + base.name + '\n按 Ctrl+C 停止。');
  let previous = new Set();
  const retryAfter = new Map();
  while (true) {
    try {
      const files = await pdfFiles();
      for (const file of files) {
        if (!previous.has(file.id) || state[file.id]?.done || Date.now() < (retryAfter.get(file.id) ?? 0)) continue;
        try {
          await upload(file, base, state);
          retryAfter.delete(file.id);
        } catch (error) {
          retryAfter.set(file.id, Date.now() + 120_000);
          console.error(file.name + '：' + error.message + '。两分钟后重试。');
        }
      }
      previous = new Set(files.map(file => file.id));
    } catch (error) {
      console.error('扫描失败：' + error.message);
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}

async function main() {
  if (!process.env.IMA_PDF_CLIENT_ID || !process.env.IMA_PDF_API_KEY) throw Error('请先配置 ima 凭证');
  await fs.mkdir(folder, { recursive: true });
  await (process.argv[2] === '--setup' ? setup() : watch());
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { folder, pdfFiles, upload, hasDocumentType, verifyMedia };
