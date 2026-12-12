const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync, execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { folder, pdfFiles, upload, hasDocumentType, verifyMedia } = require('./ima-pdf.cjs');
const { baiduTitle } = require('./baidu-title.cjs');
const { azureTitle } = require('./azure-title.cjs');
const run = promisify(execFile);

async function localFiles({ action, name, query, type, order, page }) {
  if (action === 'files-list') {
    const extensions = type === 'pdf' || type === 'docx' ? ['.' + type] : ['.pdf', '.docx'];
    const groups = await Promise.all(extensions.map(extension => pdfFiles(extension)))
      .catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const search = typeof query === 'string' ? query.trim().toLowerCase().slice(0, 260) : '';
    const files = groups.flat().filter(file => file.name.toLowerCase().includes(search));
    files.sort(order === 'name' ?
      (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) :
      (a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.name.localeCompare(b.name));
    const pageSize = 60;
    const pages = Math.max(1, Math.ceil(files.length / pageSize));
    page = Number.isSafeInteger(page) ? Math.min(pages, Math.max(1, page)) : 1;
    return {
      ok: true, folder, page, pages, total: files.length,
      files: files.slice((page - 1) * pageSize, page * pageSize).map(({ name, stat }) => ({
        name, size: stat.size, modified: stat.mtimeMs,
      })),
    };
  }
  if (!['files-open', 'files-reveal'].includes(action)) throw Error('未知文件操作');
  if (typeof name !== 'string' || /[\\/:\u0000-\u001f]/.test(name) || !/\.(pdf|docx)$/i.test(name)) {
    throw Error('只能打开下载目录里的 PDF 或 DOCX');
  }
  const target = path.join(folder, name);
  const stat = await fs.lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!stat?.isFile()) throw Error('文件已移动或找不到，请刷新列表');

  if (action === 'files-open') {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:IMA_LOCAL_DOCUMENT'],
      { env: { ...process.env, IMA_LOCAL_DOCUMENT: target }, windowsHide: true, timeout: 10000 });
  } else {
    const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    // Explorer can exit with status 1 after handing off to an existing window.
    await new Promise((resolve, reject) => {
      const child = spawn(explorer, ['/select,', target], { stdio: 'ignore', windowsHide: false });
      child.once('spawn', resolve);
      child.once('error', reject);
      child.unref();
    });
  }
  return { ok: true };
}

async function bundledRuntime() {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "(Get-AppxPackage -Name OpenAI.CodexPrimaryRuntime* | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
  { encoding: 'utf8', windowsHide: true, timeout: 6500 });
  return stdout.trim();
}

async function pdfInfo(file, args) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 3500, maxBuffer: 256 * 1024 };
  try {
    return (await run('pdfinfo', [...args, file], options)).stdout;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const runtime = await bundledRuntime();
    if (!runtime) throw error;
    const executable = path.join(runtime, 'dependencies', 'native', 'poppler', 'Library', 'bin', 'pdfinfo.exe');
    return (await run(executable, [...args, file], options)).stdout;
  }
}

async function request() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1048580) throw Error('请求过长');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== bytes.length - 4) throw Error('请求格式有误');
  return JSON.parse(bytes.subarray(4).toString('utf8'));
}

async function stagePdf({ action, id, offset, data, name, size, format, displayTitle, readDoi }) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw Error('下载任务 ID 无效');
  const staging = path.join(folder, '.ima-downloads');
  await fs.mkdir(staging, { recursive: true });
  const partial = path.join(staging, id + '.part');
  if (action === 'pdf-cancel') {
    await fs.unlink(partial).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return {ok:true};
  }
  if (action === 'pdf-front-title') {
    try {
      const localPython = path.join(__dirname, '.pdf-tools', 'Scripts', 'python.exe');
      const bundled = await fs.access(localPython).then(() => false, () => true);
      const runtime = bundled ? await bundledRuntime().catch(() => '') : '';
      if (bundled && !runtime) return { ok: true };
      const python = bundled ? path.join(runtime, 'dependencies', 'python', 'python.exe') : localPython;
      const { stdout } = await run(python, ['-I', '-B', '-X', 'utf8', path.join(__dirname, 'pdf-front-title.py'), partial],
        { encoding: 'utf8', windowsHide: true, timeout: 40000, maxBuffer: 64 * 1024 });
      const { doi, title } = JSON.parse(stdout);
      return { ok: true, doi, title };
    } catch {
      return { ok: true };
    }
  }
  if (action === 'pdf-title') {
    let title;
    try {
      const stdout = await pdfInfo(partial, ['-enc', 'UTF-8']);
      title = /^Title:[ \t]*([^\r\n]+)/m.exec(stdout)?.[1]?.trim();
    } catch { /* XMP can still supply the title. */ }
    const usable = title && title.length <= 500 && !/\.\.\d+$|\.pdf$|^(untitled|microsoft word|adobe|full text)/i.test(title);
    const xmp = readDoi || !usable ? await pdfInfo(partial, ['-meta']).catch(() => '') : '';
    // Most PDFs expose the DOI as a plain value. The browser parser handles other XMP layouts.
    const doi = /<(?:prism:doi|dc:identifier)>\s*(?:(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/))?(10\.\d{4,9}\/[a-z0-9._;():/+\-]+)\s*<\//i.exec(xmp)?.[1];
    return { ok: true, title: usable ? title : undefined, doi, xmp: xmp.slice(0, 120000) };
  }
  if (action === 'pdf-chunk') {
    if (!Number.isInteger(offset) || offset < 0 || typeof data !== 'string') throw Error('下载分段无效');
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > 512 * 1024 || offset + bytes.length > 200 * 1024 * 1024) {
      throw Error('下载分段超出大小限制');
    }
    const handle = await fs.open(partial, offset === 0 ? 'wx' : 'a');
    try {
      if ((await handle.stat()).size !== offset) throw Error('下载分段顺序有误');
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    return {ok:true};
  }
  if (action !== 'pdf-finish') throw Error('未知下载操作');
  const extension = format === 'docx' ? '.docx' : '.pdf';
  const handle = await fs.open(partial, 'r');
  try {
    if (!Number.isInteger(size) || size <= 0 || (await handle.stat()).size !== size) {
      throw Error('PDF 下载未完成');
    }
    if (extension === '.docx') {
      if (!hasDocumentType(await handle.readFile(), extension)) throw Error('响应内容不是 DOCX');
    } else {
      const header = Buffer.alloc(1024);
      const {bytesRead} = await handle.read(header, 0, header.length, 0);
      if (!hasDocumentType(header.subarray(0, bytesRead), extension)) throw Error('响应内容不是 PDF');
    }
  } finally {
    await handle.close();
  }
  const stem = (typeof displayTitle === 'string' && displayTitle.trim() && extension === '.pdf' ?
    displayTitle.trim() : path.parse(path.basename(String(name || '论文'))).name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 140) || '论文';
  const safe = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem) ? '_' + stem : stem;
  let file = path.join(folder, safe + extension);
  try {
    await fs.link(partial, file);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    file = path.join(folder, safe + '-' + id.slice(0, 8) + extension);
    await fs.link(partial, file);
  }
  await fs.unlink(partial);
  return {ok:true,file};
}

async function crossrefTitle(doi) {
  if (typeof doi !== 'string' || doi.length > 300 || !/^10\.\d{4,9}\/[a-z0-9._;():/+\-]+$/i.test(doi) ||
      doi.split('/').some(part => part === '.' || part === '..')) return { ok: true };
  const response = await fetch('https://api.crossref.org/works/' + encodeURIComponent(doi), {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) return { ok: true };
  const { message } = await response.json();
  const title = message?.title?.[0];
  return typeof title === 'string' && title.length <= 2000 && message?.DOI?.toLowerCase() === doi.toLowerCase()
    ? { ok: true, title } : { ok: true };
}

async function handle() {
  const message = await request();
  if (typeof message.action === 'string' && message.action.startsWith('files-')) return localFiles(message);
  if (message.action === 'crossref-title') return crossrefTitle(message.doi);
  if (typeof message.action === 'string' && message.action.startsWith('baidu-')) return baiduTitle(message);
  if (typeof message.action === 'string' && message.action.startsWith('azure-')) return azureTitle(message);
  if (typeof message.action === 'string' && message.action.startsWith('pdf-')) return stagePdf(message);
  const { file } = message;
  if (typeof file !== 'string' || path.dirname(path.resolve(file)).toLowerCase() !== folder.toLowerCase()) {
    throw Error('文件须保存在 ' + folder);
  }
  const extension = path.extname(file).toLowerCase();
  if (extension !== ".pdf" && extension !== ".docx") throw Error("仅支持 PDF 和 DOCX");
  const entry = (await pdfFiles(extension)).find(item => item.file.toLowerCase() === path.resolve(file).toLowerCase());
  if (!entry) return { ok: true, message: '本地文件已找不到，已跳过' };
  const stateFile = path.join(__dirname, '上传记录.json');
  const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const base = JSON.parse(await fs.readFile(path.join(__dirname, '配置.json'), 'utf8'));
  const credentials = JSON.parse(execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(__dirname, 'edge-credentials.ps1'),
  ], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  process.env.IMA_PDF_CLIENT_ID = credentials.id;
  process.env.IMA_PDF_API_KEY = credentials.key;
  console.log = (...parts) => console.error(...parts);
  if (!state[entry.id]?.done) await upload(entry, base, state);
  const { mediaId } = state[entry.id] || {};
  if (!mediaId) return { ok: true, message: '文件内容与格式不符，已跳过' };
  const receipt = await verifyMedia(mediaId);
  if (receipt.available) return { ok: true, message: '已提交至「' + base.name + '」并确认原文可访问' };
  const reason = Number.isInteger(receipt.code) ? '（' + receipt.code + '）' : '';
  return { ok: true, unverified: true, message: '「' + base.name + '」已收到提交，但原文暂无法验证' + reason };
}

function send(response) {
  const json = Buffer.from(JSON.stringify(response));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length);
  process.stdout.write(Buffer.concat([header, json]));
}
handle().then(send, error => send({ ok: false, error: error.message }));
