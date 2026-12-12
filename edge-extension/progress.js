const status = document.querySelector('#status');
const jobs = document.querySelector('#jobs');
const retry = document.querySelector('#retry');
const siteDetection = document.querySelector('#enable-site-detection');
const chineseTitle = document.querySelector('#chinese-title');
const translationStatus = document.querySelector('#translation-status');
const providerSelect = document.querySelector('#translation-provider');
const providerNames = { baidu: '百度翻译', azure: '微软 Azure Translator' };
const filename = file => file.split(/[\\/]/).pop();

async function setupSiteDetection() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!tab?.url?.startsWith('https://')) return;
  const origin = 'https://' + new URL(tab.url).hostname + '/*';
  if (await chrome.permissions.contains({origins: [origin]})) return;
  siteDetection.hidden = false;
  siteDetection.addEventListener('click', async () => {
    siteDetection.disabled = true;
    try {
      if (await chrome.permissions.request({origins: [origin]})) {
        siteDetection.hidden = true;
        await chrome.runtime.sendMessage({action: 'refresh-page-icon'});
      }
    } finally {
      siteDetection.disabled = false;
    }
  });
}
void setupSiteDetection().catch(() => {});
void chrome.runtime.sendMessage({action: 'refresh-page-icon'}).catch(() => {});

function showTranslationStatus(message) {
  translationStatus.textContent = message;
  translationStatus.hidden = !message;
}

async function translationHost(message) {
  const result = await chrome.runtime.sendNativeMessage('com.codex.ima_pdf', message);
  if (!result?.ok) throw Error(result?.error || '本机组件无响应');
  return result;
}

async function loadTranslationSettings(selected) {
  providerSelect.disabled = true;
  chineseTitle.disabled = true;
  try {
    const { useChineseTitle, translationProvider } = await chrome.storage.local.get(['useChineseTitle', 'translationProvider']);
    const provider = (selected || translationProvider) === 'azure' ? 'azure' : 'baidu';
    providerSelect.value = provider;
    for (const name of Object.keys(providerNames)) {
      document.querySelector('#' + name + '-settings').hidden = name !== provider;
    }
    const { configured } = await translationHost({ action: provider + '-status' });
    if (selected) {
      await chrome.storage.local.set({ translationProvider: provider, useChineseTitle: Boolean(configured && useChineseTitle) });
    }
    chineseTitle.checked = Boolean(configured && useChineseTitle);
    chineseTitle.disabled = !configured;
    showTranslationStatus(configured ? '' : '填写' + providerNames[provider] + '凭证后即可启用。');
  } catch {
    showTranslationStatus('无法读取翻译设置，请检查本机组件。');
  } finally {
    providerSelect.disabled = false;
  }
}
void loadTranslationSettings();
providerSelect.addEventListener('change', () => { void loadTranslationSettings(providerSelect.value); });

chineseTitle.addEventListener('change', async () => {
  await chrome.storage.local.set({ useChineseTitle: chineseTitle.checked });
  showTranslationStatus(chineseTitle.checked ? '已启用' + providerNames[providerSelect.value] + '。' : '已关闭题名翻译。');
});

for (const provider of Object.keys(providerNames)) {
  const form = document.querySelector('#' + provider + '-credentials');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(form));
    const save = form.querySelector('button');
    save.disabled = true;
    providerSelect.disabled = true;
    try {
      await translationHost({ action: provider + '-configure', ...fields });
      form.reset();
      await chrome.storage.local.set({ translationProvider: provider, useChineseTitle: true });
      chineseTitle.checked = true;
      chineseTitle.disabled = false;
      document.querySelector('#' + provider + '-settings').open = false;
      showTranslationStatus('凭证已在本机保存，将在首次翻译时验证。');
    } catch (error) {
      showTranslationStatus(error.message);
    } finally {
      save.disabled = false;
      providerSelect.disabled = false;
    }
  });
}

function cancelButton(row, key) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cancel';
  button.textContent = '×';
  button.setAttribute('aria-label', '取消任务');
  button.title = '取消任务';
  button.addEventListener('click', async () => {
    button.disabled = true;
    await chrome.runtime.sendMessage({action:'cancel-task', key});
    await refresh();
  });
  row.prepend(button);
}

async function refresh() {
  const stored = await chrome.storage.local.get(null);
  const entries = Object.entries(stored);
  const queued = entries.filter(([key]) => key.startsWith('explicit-pdf:'));
  const session = await chrome.storage.session.get(null);
  const rows = [];
  for (const [key, task] of Object.entries(session)) {
    if (!key.startsWith('direct:')) continue;
    const row = document.createElement('li');
    const known = task.total > 0 && task.done <= task.total;
    const progress = document.createElement('progress');
    progress.max = 100;
    if (known) progress.value = Math.floor(task.done * 100 / task.total);
    row.textContent = (task.name || 'PDF') + ' · 下载中' + (known ? ' ' + progress.value + '%' : '');
    row.append(progress);
    cancelButton(row, key);
    rows.push(row);
  }
  for (const [key, task] of queued) {
    const row = document.createElement('li');
    const file = typeof task === 'string' ? task : task.file;
    const uploading = session.uploadingKey === key;
    row.textContent = filename(file) + (uploading ? ' · 正在上传或确认入库' : ' · 等待上传');
    if (task.namingIssue) row.textContent += ' · ' + task.namingIssue;
    if (!uploading) cancelButton(row, key);
    rows.push(row);
  }
  jobs.replaceChildren(...rows);
  status.textContent = stored.latestStatus?.title || '暂无任务。右键扩展图标或 PDF 链接可开始下载。';
  retry.hidden = queued.length === 0 || stored.latestStatus?.text !== '!';
}
retry.addEventListener('click', async () => { await chrome.runtime.sendMessage({action:'retry-queue'}); await refresh(); });
void refresh();
setInterval(() => { void refresh(); }, 750);
