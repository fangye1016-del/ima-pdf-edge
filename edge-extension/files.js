const elements = Object.fromEntries([
  'folder', 'open-folder', 'rows', 'count', 'feedback', 'search', 'type', 'order', 'previous', 'next', 'refresh',
].map(id => [id, document.getElementById(id)]));
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const sizes = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
let page = 1;
let requestId = 0;
let searchTimer;

async function localFiles(message) {
  const result = await chrome.runtime.sendNativeMessage('com.codex.ima_pdf', message);
  if (!result?.ok) throw Error(result?.error || '本机组件无响应');
  return result;
}

function sizeLabel(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return sizes.format(bytes / 1024) + ' KB';
  return sizes.format(bytes / 1048576) + ' MB';
}

function messageRow(message) {
  const row = document.createElement('tr');
  const cell = row.insertCell();
  cell.colSpan = 4;
  cell.className = 'muted';
  cell.textContent = message;
  return row;
}

function fileButton(label, action, name) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', () => { void openFile(button, action, name); });
  return button;
}

async function openFile(button, action, name) {
  elements.feedback.textContent = '';
  button.disabled = true;
  try {
    await localFiles({ action, name });
  } catch (error) {
    elements.feedback.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function renderFile(file) {
  const row = document.createElement('tr');
  const open = fileButton(file.name, 'files-open', file.name);
  open.className = 'file';
  row.insertCell().append(open);
  row.insertCell().textContent = sizeLabel(file.size);
  row.insertCell().textContent = date.format(file.modified);
  const locate = fileButton('定位', 'files-reveal', file.name);
  locate.setAttribute('aria-label', '在资源管理器定位 ' + file.name);
  row.insertCell().append(locate);
  return row;
}

async function loadFiles(targetPage = page) {
  const id = ++requestId;
  elements.previous.disabled = true;
  elements.next.disabled = true;
  elements.feedback.textContent = '';
  try {
    const result = await localFiles({
      action: 'files-list', page: targetPage, query: elements.search.value,
      type: elements.type.value, order: elements.order.value,
    });
    if (id !== requestId) return;
    page = result.page;
    elements.folder.textContent = result.folder;
    elements.rows.replaceChildren(...(result.files.length ? result.files.map(renderFile) :
      [messageRow('没有找到匹配的 PDF 或 DOCX。')]));
    elements.count.textContent = result.total + ' 个文件 · 第 ' + page + ' / ' + result.pages + ' 页';
    elements.previous.disabled = page <= 1;
    elements.next.disabled = page >= result.pages;
  } catch (error) {
    if (id !== requestId) return;
    elements.rows.replaceChildren(messageRow('无法读取下载目录'));
    elements.count.textContent = '';
    elements.feedback.textContent = error.message;
  }
}

elements.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void loadFiles(1); }, 200);
});
elements.type.addEventListener('change', () => { void loadFiles(1); });
elements.order.addEventListener('change', () => { void loadFiles(1); });
elements.refresh.addEventListener('click', () => { void loadFiles(); });
elements.previous.addEventListener('click', () => { void loadFiles(page - 1); });
elements.next.addEventListener('click', () => { void loadFiles(page + 1); });
elements['open-folder'].addEventListener('click', () => { void openFile(elements['open-folder'], 'files-open-folder'); });
void loadFiles(1);
