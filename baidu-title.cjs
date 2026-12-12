const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { translationCredentials } = require('./translation-credentials.cjs');

const monthlyLimit = 45000;
const translationErrors = {
  '52003': '百度翻译未授权，请确认 APP ID 已开通通用文本翻译 API',
  '54001': '百度翻译签名错误，请核对同一账号的 APP ID 和通用文本翻译密钥',
  '54003': '百度翻译请求过频',
  '54004': '百度翻译额度或余额不足',
  '58000': '百度翻译拒绝了当前 IP，请检查平台的 IP 设置',
  '58002': '百度通用文本翻译服务已关闭',
};
const monthFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
});

async function translate(title, { appid, key }) {
  const salt = crypto.randomBytes(12).toString('hex');
  const sign = crypto.createHash('md5').update(appid + title + salt + key).digest('hex');
  const response = await fetch('https://fanyi-api.baidu.com/api/trans/vip/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ q: title, from: 'auto', to: 'zh', appid, salt, sign }),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  }).catch(() => { throw Error('百度翻译连接失败或超时'); });
  if (!response.ok) throw Error('百度翻译请求失败（HTTP ' + response.status + '）');
  const result = await response.json().catch(() => { throw Error('百度翻译返回了无法读取的结果'); });
  const code = String(result.error_code ?? '');
  if (/^\d{4,6}$/.test(code) && code !== '52000') {
    throw Error((translationErrors[code] || '百度翻译请求失败') + '（' + code + '）');
  }
  const translated = result.trans_result?.[0]?.dst;
  if (typeof translated !== 'string' || !/\p{Script=Han}/u.test(translated)) throw Error('百度翻译未返回中文题名');
  return { title: translated };
}

async function baiduTitle({ action, appid, key, title }) {
  if (action === 'baidu-configure') {
    appid = typeof appid === 'string' ? appid.trim() : '';
    key = typeof key === 'string' ? key.trim() : '';
    if (!/^\d{8,24}$/.test(appid) || !/^[a-z0-9_-]{8,128}$/i.test(key)) throw Error('请检查百度翻译 APP ID 和密钥');
    translationCredentials('baidu', 'Save', JSON.stringify({ appid, key }));
    return { ok: true };
  }
  if (action === 'baidu-status') return { ok: true, configured: Boolean(translationCredentials('baidu', 'Read')) };
  if (action !== 'baidu-translate') throw Error('未知翻译操作');
  if (typeof title !== 'string' || title.length > 500 || !title.trim() || /[\u0000-\u001f]/u.test(title)) return { ok: true };
  const account = translationCredentials('baidu', 'Read');
  if (!account) throw Error('尚未设置百度翻译凭证');
  const lockPath = path.join(__dirname, 'baidu-usage.lock');
  let lock;
  try {
    lock = await fs.open(lockPath, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Error('本机正在翻译另一篇论文');
  }
  try {
    const usagePath = path.join(__dirname, 'baidu-usage-' + account.appid + '-' + monthFormat.format() + '.jsonl');
    const previous = await fs.readFile(usagePath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const entries = previous.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const used = entries.reduce((total, entry) => total + entry.count, 0);
    if (used + title.length > monthlyLimit) throw Error('已达到扩展本月的百度翻译用量上限');
    await delay(Math.max(0, 1100 - (Date.now() - (entries.at(-1)?.time || 0))));
    await fs.appendFile(usagePath, JSON.stringify({ count: title.length, time: Date.now() }) + '\n');
    return { ok: true, ...(await translate(title, account)) };
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

module.exports = { baiduTitle };
