const host = 'com.codex.ima_pdf';
let draining = false;
let rescan = false;
let uploadingKey = null;
const cancelled = new Set();
const activeDownloads = new Map();
const iconChecks = new Map();
const iconPaths = {
  idle: {16: 'icons/pdf-idle-16.png', 32: 'icons/pdf-idle-32.png'},
  ready: {16: 'icons/pdf-ready-16.png', 32: 'icons/pdf-ready-32.png'},
};
const successBadgeDuration = 4000;
let badgeRevision = 0;
let successTimer;
let titleDocument;

async function parseTitleMetadata(metadata) {
  const url = chrome.runtime.getURL('title.html');
  if (!titleDocument) {
    titleDocument = (async () => {
      const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
      if (!contexts.length) {
        await chrome.offscreen.createDocument({
          url: 'title.html', reasons: ['DOM_PARSER'], justification: 'Parse PDF title metadata.',
        });
      }
    })().finally(() => { titleDocument = undefined; });
  }
  await titleDocument;
  return chrome.runtime.sendMessage({ action: 'read-pdf-title', ...metadata });
}

function normalizeDoi(value) {
  const doi = value?.trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, '');
  return doi && /^10\.\d{4,9}\/[a-z0-9._;():/+\-]+$/i.test(doi) && doi.length <= 300 ? doi : undefined;
}

function doiFromUrl(value) {
  try {
    const url = new URL(value);
    const pathDoi = /(?:^|\/)(10\.\d{4,9}\/[^?#]+)$/i.exec(decodeURIComponent(url.pathname))?.[1];
    return normalizeDoi(url.searchParams.get('doi')) || normalizeDoi(pathDoi?.replace(/\.pdf$/i, ''));
  } catch {
    return undefined;
  }
}

function normalizeTitle(value) {
  if (typeof value !== 'string') return undefined;
  const title = value.replace(/\s+/gu, ' ').trim();
  return title && title.length <= 500 && !/[\u0000-\u001f]/u.test(title) ? title : undefined;
}

async function lookupCrossrefTitle(doi) {
  if (!doi) return undefined;
  try {
    const { title } = await nativeDownload({ action: 'crossref-title', doi });
    if (title && !/[<&]/.test(title)) return normalizeTitle(title);
    if (title) return normalizeTitle((await parseTitleMetadata({ crossrefTitle: title }))?.title);
  } catch { /* Use local metadata when Crossref is unavailable. */ }
  return undefined;
}

async function translateDownloadedTitle(id, article, urlDoi, signal, provider) {
  const doi = normalizeDoi(article?.doi) || urlDoi;
  let pdfDoi;
  let original = await lookupCrossrefTitle(doi);
  if (!original) {
    signal.throwIfAborted();
    if (!doi || !article?.title) {
      const metadata = await nativeDownload({ action: 'pdf-title', id, readDoi: !doi }).catch(() => ({}));
      const needsXmp = metadata.xmp && (!metadata.title || (!doi && !metadata.doi));
      const pdf = needsXmp ? await parseTitleMetadata(metadata).catch(() => metadata) : metadata;
      pdfDoi = normalizeDoi(pdf?.doi);
      if (!doi) original = await lookupCrossrefTitle(pdfDoi);
      original ||= normalizeTitle(article?.title) || normalizeTitle(pdf?.title);
    } else {
      original = normalizeTitle(article.title);
    }
  }
  if (!original) {
    signal.throwIfAborted();
    const front = await nativeDownload({ action: 'pdf-front-title', id }).catch(() => ({}));
    const frontDoi = normalizeDoi(front.doi);
    signal.throwIfAborted();
    if (frontDoi && ![doi, pdfDoi].some(value => value?.toLowerCase() === frontDoi.toLowerCase())) {
      original = await lookupCrossrefTitle(frontDoi);
    }
    original ||= normalizeTitle(front.title);
  }
  signal.throwIfAborted();
  if (!original || /\p{Script=Han}/u.test(original)) return original;
  const action = provider === 'azure' ? 'azure-translate' : 'baidu-translate';
  return (await nativeDownload({ action, title: original })).title;
}

async function articleMetadata(tabId, selectedLink) {
  try {
    const [{result}] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [selectedLink || null],
      func: link => {
        const meta = name => document.querySelector('meta[name="' + name + '" i]')?.content?.trim();
        if (link) {
          const declared = meta('citation_pdf_url');
          if (!declared || new URL(declared, document.baseURI).href !== link) return;
        }
        const title = (meta('citation_title') || meta('dc.title') || '').replace(/\s+/gu, ' ');
        return {
          doi: meta('citation_doi') || meta('dc.identifier'),
          title: title.length <= 500 && !/\.pdf$|^(untitled|full text)$/i.test(title) ? title : undefined,
        };
      },
    });
    return result;
  } catch {
    return undefined;
  }
}

async function badge(text, title) {
  const revision = ++badgeRevision;
  clearTimeout(successTimer);
  const expiresAt = text === 'OK' ? Date.now() + successBadgeDuration : undefined;
  await chrome.storage.local.set({ latestStatus: expiresAt ? { text, title, expiresAt } : { text, title } });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title });
  if (expiresAt) {
    successTimer = setTimeout(() => {
      if (revision === badgeRevision) void clearExpiredSuccessBadge();
    }, successBadgeDuration);
  }
}

async function clearExpiredSuccessBadge() {
  const revision = badgeRevision;
  const { latestStatus } = await chrome.storage.local.get('latestStatus');
  if (revision === badgeRevision && latestStatus?.text === 'OK' && Date.now() >= (latestStatus.expiresAt || 0)) {
    await chrome.action.setBadgeText({ text: '' });
  }
}

async function drain() {
  if (draining) {
    rescan = true;
    return;
  }
  draining = true;
  try {
    do {
      rescan = false;
      const entries = Object.entries(await chrome.storage.local.get(null));
      for (const [key, task] of entries) {
        if (!key.startsWith('explicit-pdf:') || cancelled.has(key)) continue;
        const file = typeof task === 'string' ? task : task.file;
        const namingNote = task.namingIssue ? '。已保留原文件名，' + task.namingIssue : '';
        uploadingKey = key;
        try {
          if (!(await chrome.storage.local.get(key))[key]) continue;
          await chrome.storage.session.set({ uploadingKey: key });
          await badge('…', '正在上传到 ima：' + file.split(String.fromCharCode(92)).pop());
          const result = await chrome.runtime.sendNativeMessage(host, { file });
          if (!result?.ok) throw Error(result?.error || '本机组件无响应');
          await chrome.storage.local.remove(key);
          await badge(result.unverified ? '!' : 'OK', 'ima：' + result.message + namingNote);
        } catch (error) {
          await badge('!', 'ima：' + error.message + '。稍后自动重试' + namingNote);
          break;
        }
        finally {
          uploadingKey = null;
          await chrome.storage.session.remove("uploadingKey");
        }
      }
    } while (rescan);
  } finally {
    draining = false;
  }
}


async function nativeDownload(message) {
  const result = await chrome.runtime.sendNativeMessage(host, message);
  if (!result?.ok) throw Error(result?.error || '本机下载组件无响应');
  return result;
}

async function openPublisherDownload(tabId, pageUrl, id, signal, link) {
  async function run(action) {
    const [{result}] = await chrome.scripting.executeScript({
      target: {tabId}, func: publisherPageDownload, args: [action, id, pageUrl, link],
    });
    if (result?.error) throw Error(result.error);
    if (!result) throw Error('出版社下载页面没有响应');
    return result;
  }
  const cancel = () => run('close').catch(() => {});
  signal.addEventListener('abort', cancel, {once:true});
  try {
    signal.throwIfAborted();
    const info = await run('open');
    signal.throwIfAborted();
    if (!info.ok) {
      signal.removeEventListener('abort', cancel);
      if (info.challenge) throw Error('出版社返回了 Cloudflare 验证页面。请在当前标签页完成网站正常验证后重试');
    }
    return {
      ok: info.ok,
      status: info.status,
      url: info.url,
      headers: new Map(Object.entries(info.headers)),
      body: info.ok ? {
        getReader: () => ({
          async read() {
            signal.throwIfAborted();
            const result = await run('read');
            return result.done ? {done:true} : {
              done:false, value:Uint8Array.from(atob(result.data), char => char.charCodeAt(0)),
            };
          },
          async cancel() {
            signal.removeEventListener('abort', cancel);
            await cancel();
          },
        }),
      } : null,
    };
  } catch (error) {
    signal.removeEventListener('abort', cancel);
    await cancel();
    throw error;
  }
}

async function publisherPageDownload(action, id, pageUrl, link) {
  const jobs = action === 'probe' ? null : (globalThis.__codexImaPublisherDownloads ??= new Map());
  try {
    if (location.href !== pageUrl) throw Error('出版社页面已切换，请重新发起下载');
    if (action === 'close') {
      jobs.get(id)?.controller.abort();
      jobs.delete(id);
      return {ok:true};
    }
    if (action === 'read') {
      const job = jobs.get(id);
      if (!job?.reader) throw Error('出版社下载已停止');
      if (!job.pending?.length) {
        const result = await job.reader.read();
        if (result.done) return {done:true};
        job.pending = result.value;
      }
      const bytes = job.pending.subarray(0, 512 * 1024);
      job.pending = job.pending.subarray(bytes.length);
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      return {data:btoa(binary)};
    }
    if (action === 'inspect' || action === 'probe') {
      if (document.contentType === 'application/pdf') return { kind:'pdf', url:location.href };

      function pdfUrl(raw) {
        if (!raw?.trim()) return null;
        try {
          const url=new URL(raw,document.baseURI);
          if(url.protocol!=='https:'||url.username||url.password) return null;
          url.hash='';
          return url.href;
        } catch {
          return null;
        }
      }

      const metadata=new Set();
      for(const meta of document.querySelectorAll('meta[name],meta[property]')) {
        const key=(meta.getAttribute('name')||meta.getAttribute('property')||'').toLowerCase();
        if(key!=='citation_pdf_url') continue;
        const url=pdfUrl(meta.content);
        if(url)metadata.add(url);
      }

      // Match the current DOI on web readers, including hidden menu links.
      const readerDoi=/^\/doi\/epdf\/(10\.[^/]+\/.+?)(?:\/)?$/i.exec(location.pathname)?.[1];
      function candidates() {
        const current=new Set(), labelled=new Set();
        for(const anchor of document.querySelectorAll('a[href]')) {
          const url=pdfUrl(anchor.getAttribute('href'));
          if(!url) continue;
          const path=new URL(url).pathname;
          const label=[anchor.innerText,anchor.title,anchor.getAttribute('aria-label')].filter(Boolean).join(' ').replace(/\s+/g,' ').trim();
          if(/supplement|supporting|appendix|附录|补充|附件/i.test(label+' '+path)) continue;
          const doi=/^\/doi\/(?:pdf|pdfdirect)\/(.+)$/i.exec(path)?.[1];
          if(readerDoi && doi?.toLowerCase()===readerDoi.toLowerCase()) current.add(url);
          if(!anchor.getClientRects().length||anchor.closest('[hidden],[aria-hidden="true"]')) continue;
          const labelledPdf=/\b(?:download|view|open)\s+(?:the\s+|full[-\s]text\s+)?pdf\b|\bpdf\s+download\b|下载\s*(?:全文\s*)?pdf|pdf\s*下载|查看\s*pdf/i.test(label);
          const filePath=/\.pdf$|(?:^|\/)(?:pdf(?:direct)?|article-?pdf|pdfft)(?:\/|$)/i.test(path);
          if(labelledPdf||(/^pdf(?:\s|$)/i.test(label)&&filePath)) labelled.add(url);
        }
        return current.size ? current : labelled;
      }

      let links=readerDoi ? candidates() : metadata.size ? metadata : candidates();
      let readerMenu = false;
      if(!links.size && (action === 'inspect' || readerDoi)) {
        const menus=[...document.querySelectorAll('button[aria-expanded="false"],[role="button"][aria-expanded="false"]')]
          .filter(button=>button.getClientRects().length && /^(?:download|下载)$/i.test(
            (button.getAttribute('aria-label')||button.title||button.innerText||'').trim()));
        if (action === 'probe' && menus.length === 1) return { kind: 'reader', url: location.href };
        if(action === 'inspect' && menus.length===1) {
          // Only the explicit download action expands the reader menu.
          readerMenu = true;
          menus[0].click();
          for(let attempt=0;attempt<5&&!links.size;attempt++){
            await new Promise(resolve=>setTimeout(resolve,100));
            links=candidates();
          }
          if(menus[0].getAttribute('aria-expanded')==='true')menus[0].click();
        }
      }
      if(!links.size&&readerDoi)links=metadata;
      if(links.size!==1) throw Error(links.size?'找到多个正文 PDF 链接，请右键指定其中一个':'未找到明确的正文 PDF 链接');
      return {kind:readerDoi||readerMenu?'reader':'link',url:[...links][0]};
    }
    const url=new URL(link || pageUrl,location.href);
    if(url.protocol!=='https:'||url.username||url.password)throw Error('请选择有效的 HTTPS PDF 地址');
    const controller = new AbortController();
    const job = {controller};
    jobs.set(id, job);
    const response = await fetch(url, {
      credentials:'include', signal:AbortSignal.any([controller.signal, AbortSignal.timeout(240000)]),
    });
    if (response.ok && response.body) job.reader = response.body.getReader();
    else {
      controller.abort();
      jobs.delete(id);
    }
    return {ok:Boolean(job.reader), status:response.status, url:response.url || url.href,
      challenge:response.headers.get('cf-mitigated') === 'challenge', headers:{
      'content-length':response.headers.get('content-length'),
      'content-disposition':response.headers.get('content-disposition'),
      'content-type':response.headers.get('content-type'),
    }};
  } catch (error) {
    jobs.get(id)?.controller.abort();
    jobs.delete(id);
    return {error:error.message};
  }
}

async function downloadForIma(url, publisherTab = null, link = null, article) {
  const id = crypto.randomUUID();
  const key = 'direct:' + id;
  const controller = new AbortController();
  activeDownloads.set(id, controller);
  try {
    const address = new URL(url);
    if (address.protocol !== 'https:' || address.username || address.password) throw Error('请选择 HTTPS PDF 链接');
    await chrome.storage.session.set({ [key]: { name: address.pathname.split('/').pop(), done: 0 } });
    await badge('…', 'ima：正在连接 PDF 下载地址');
    const response = publisherTab === null ?
      await fetch(address, { credentials: 'include', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(240000)]) }) :
      await openPublisherDownload(publisherTab, address.href, id, controller.signal, link);
    if (!response.ok || !response.body) throw Error('下载失败，HTTP ' + response.status);
    const reader = response.body.getReader();
    const total = Number(response.headers.get('content-length'));
    let written = 0, used = 0;
    const buffer = new Uint8Array(512 * 1024);
    async function flush() {
      if (!used) return;
      if (!written && !new TextDecoder().decode(buffer.subarray(0, Math.min(used, 1024))).includes('%PDF-')) {
        throw Error('网站没有返回 PDF，请确认当前会话可以下载原件');
      }
      if (written + used > 200 * 1024 * 1024) throw Error('文件超过 200 MB');
      let binary = '';
      for (let offset = 0; offset < used; offset += 8192) {
        binary += String.fromCharCode(...buffer.subarray(offset, Math.min(used, offset + 8192)));
      }
      controller.signal.throwIfAborted();
      await nativeDownload({ action: 'pdf-chunk', id, offset: written, data: btoa(binary) });
      written += used;
      await chrome.storage.session.set({ [key]: { name: address.pathname.split('/').pop(), done: written, total } });
      used = 0;
      await badge('…', 'ima：正在下载 PDF · ' + (total > 0 && written <= total ?
        Math.min(99, Math.floor(written * 100 / total)) + '%' : (written / 1048576).toFixed(1) + ' MB'));
    }
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length;) {
          const amount = Math.min(buffer.length - used, value.length - offset);
          buffer.set(value.subarray(offset, offset + amount), used);
          used += amount;
          offset += amount;
          if (used === buffer.length) await flush();
        }
      }
      await flush();
      if (!written) throw Error('下载内容为空');
    } finally {
      await reader.cancel().catch(() => {});
    }
    const disposition = response.headers.get('content-disposition') || '';
    const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)?.[1];
    let name = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(disposition);
    const typeName = /(?:^|;)\s*name\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(response.headers.get('content-type') || '');
    name = name?.[1] || name?.[2] || typeName?.[1] || typeName?.[2]?.trim() ||
      new URL(response.url || address.href).pathname.split('/').pop();
    if (encoded) {
      try { name = decodeURIComponent(encoded); } catch { /* Keep the regular filename. */ }
    }
    let displayTitle, namingIssue;
    const { useChineseTitle, translationProvider } = await chrome.storage.local.get(['useChineseTitle', 'translationProvider']);
    if (useChineseTitle && !controller.signal.aborted) {
      await badge('…', 'ima：正在读取并翻译 PDF 题名');
      const urlDoi = doiFromUrl(link || url) || doiFromUrl(response.url);
      try {
        displayTitle = await translateDownloadedTitle(id, article, urlDoi, controller.signal, translationProvider);
        if (!displayTitle) namingIssue = '未找到可用的论文题名';
      } catch (error) {
        namingIssue = error.message;
      }
    }
    controller.signal.throwIfAborted();
    activeDownloads.delete(id);
    await chrome.storage.session.remove(key);
    const result = await nativeDownload({ action: 'pdf-finish', id, name, displayTitle, size: written });
    await chrome.storage.local.set({ ['explicit-pdf:' + id]: namingIssue ? { file: result.file, namingIssue } : result.file });
    await drain();
  } catch (error) {
    await nativeDownload({ action: 'pdf-cancel', id }).catch(() => {});
    if (controller.signal.aborted) await badge('', 'ima：下载已取消');
    else await badge('!', 'ima：' + error.message);
  } finally {
    activeDownloads.delete(id);
    await chrome.storage.session.remove(key);
  }
}

async function inspectPage(tab) {
  const [{result}]=await chrome.scripting.executeScript({
    target:{tabId:tab.id},func:publisherPageDownload,args:['inspect','',tab.url,null],
  });
  if(!result||result.error)throw Error(result?.error||'无法检查当前页面的 PDF 入口');
  return result;
}

async function updatePdfIcon(tab) {
  if (!Number.isInteger(tab?.id)) return;
  const tabId = tab.id;
  const check = Symbol();
  iconChecks.set(tabId, check);
  let ready = false;
  if (typeof tab.url === 'string' && /^https:\/\//i.test(tab.url)) {
    const url = new URL(tab.url);
    try {
      const [{result}] = await chrome.scripting.executeScript({
        target: { tabId }, func: publisherPageDownload, args: ['probe', '', tab.url, null],
      });
      ready = Boolean(result?.url);
    } catch {
      // Edge's built-in PDF viewer may prevent access to the document.
      ready = /\.pdf$/i.test(url.pathname);
    }
  }
  if (iconChecks.get(tabId) === check) {
    await chrome.action.setIcon({ tabId, path: ready ? iconPaths.ready : iconPaths.idle }).catch(() => {});
  }
}

async function refreshActivePdfIcon() {
  const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
  await updatePdfIcon(tab);
}

chrome.tabs.onActivated.addListener(({tabId}) => {
  void chrome.tabs.get(tabId).then(updatePdfIcon).catch(() => {});
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === 'loading' || change.url) {
    iconChecks.delete(tabId);
    void chrome.action.setIcon({tabId, path: iconPaths.idle}).catch(() => {});
  }
  if (tab.active && (change.status === 'complete' || (change.url && tab.status === 'complete'))) {
    void updatePdfIcon(tab).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener(id => { iconChecks.delete(id); });

async function downloadRedirectedReader(tab, url, article) {
  let opened;
  try {
    await badge('…','ima：正在打开官方 PDF');
    opened=await chrome.tabs.create({url,active:false,openerTabId:tab.id});
    const deadline=Date.now()+20_000;
    while(Date.now()<deadline){
      const target=await chrome.tabs.get(opened.id);
      if(target.status==='complete'&&target.url?.startsWith('https://rscj.silverchair-cdn.com/')){
        const result=await inspectPage(target);
        if(result.kind!=='pdf')throw Error('官方链接未打开 PDF 阅读器');
        await downloadForIma(target.url,target.id,result.url,{ ...article, doi: normalizeDoi(article?.doi) || doiFromUrl(url) });
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,400));
    }
    throw Error('官方链接没有打开可读取的 PDF 阅读器');
  } finally {
    if(opened?.id!==undefined)await chrome.tabs.remove(opened.id).catch(()=>{});
  }
}

async function selectCurrent(tab) {
  try {
    if(!/^https:\/\//i.test(tab.url||''))throw Error('请在论文网页或在线 PDF 页面使用此功能');
    const page=await inspectPage(tab);
    const { useChineseTitle } = await chrome.storage.local.get('useChineseTitle');
    const metadata = useChineseTitle && page.kind !== 'pdf' ? await articleMetadata(tab.id) : undefined;
    const article = useChineseTitle ? { ...metadata, doi: normalizeDoi(metadata?.doi) || doiFromUrl(tab.url) } : undefined;
    // This verified redirect opens an inline PDF on a separate origin.
    // Do not navigate other candidates automatically: attachments can trigger Save As.
    if(page.kind==='link'&&/^https:\/\/pubs\.rsc\.org\/(?:en\/content\/articlepdf\/|[^/]+\/article-pdf\/)/i.test(page.url)) {
      await downloadRedirectedReader(tab,page.url,article);
      return;
    }
    await downloadForIma(tab.url,tab.id,page.url,article);
  } catch(error) {
    await badge('!','ima：'+error.message);
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'download-current-to-ima' && tab) void selectCurrent(tab);
  if (info.menuItemId === 'download-to-ima' && info.linkUrl) {
    const sameOrigin = tab?.url && /^https:\/\//i.test(tab.url) &&
      new URL(tab.url).origin === new URL(info.linkUrl).origin;
    void (async () => {
      const { useChineseTitle } = await chrome.storage.local.get('useChineseTitle');
      const article = useChineseTitle && tab?.id !== undefined ? await articleMetadata(tab.id, info.linkUrl) : undefined;
      if (sameOrigin) await downloadForIma(tab.url, tab.id, info.linkUrl, article);
      else await downloadForIma(info.linkUrl, null, null, article);
    })().catch(error => badge('!', 'ima：' + error.message));
  }
});

async function resume() {
  await drain();
}

async function initialize() {
  await chrome.alarms.create('ima-retry', { periodInMinutes: 2 });
  await clearExpiredSuccessBadge();
  void refreshActivePdfIcon().catch(() => {});
  await resume();
}
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'ima-retry') {
    void clearExpiredSuccessBadge();
    void resume();
  }
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'download-current-to-ima', title: '下载当前 PDF 并存入 ima', contexts: ['action'],
    });
    chrome.contextMenus.create({
      id: 'download-to-ima', title: '下载此 PDF 并存入 ima', contexts: ['link'],
    });
  });
  void initialize();
});
async function cancelTask(key) {
  if (key.startsWith('direct:')) {
    const controller = activeDownloads.get(key.slice(7));
    if (!controller) return false;
    controller.abort();
    return true;
  }
  if (!key.startsWith('explicit-pdf:') || uploadingKey === key) return false;
  cancelled.add(key);
  try {
    await chrome.storage.local.remove(key);
    await badge('', 'ima：已取消上传，PDF 保留在本地');
    return true;
  } finally {
    cancelled.delete(key);
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.action === 'refresh-page-icon') void refreshActivePdfIcon().catch(() => {});
  if (message?.action === 'retry-queue') void resume();
  if (message?.action === 'cancel-task' && typeof message.key === 'string') {
    cancelTask(message.key).then(ok => respond({ok}), () => respond({ok:false}));
    return true;
  }
});
chrome.runtime.onStartup.addListener(() => { void initialize(); });
