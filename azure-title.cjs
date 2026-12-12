const { translationCredentials } = require('./translation-credentials.cjs');

const endpoints = {
  global: 'https://api.cognitive.microsofttranslator.com',
  china: 'https://api.translator.azure.cn',
};

async function azureTitle({ action, key, cloud, region, title }) {
  if (action === 'azure-configure') {
    key = typeof key === 'string' ? key.trim() : '';
    region = typeof region === 'string' ? region.trim().toLowerCase().replace(/\s+/g, '') : '';
    if (!Object.hasOwn(endpoints, cloud) || !/^[a-z0-9_-]{16,128}$/i.test(key) ||
        (region && !/^[a-z0-9-]{2,32}$/.test(region)) || (cloud === 'china' && (!region || region === 'global'))) {
      throw Error('请检查 Azure 密钥、云环境和区域');
    }
    translationCredentials('azure', 'Save', JSON.stringify({ key, cloud, region }));
    return { ok: true };
  }
  if (action === 'azure-status') return { ok: true, configured: Boolean(translationCredentials('azure', 'Read')) };
  if (action !== 'azure-translate') throw Error('未知微软翻译操作');
  if (typeof title !== 'string' || !title.trim() || title.length > 500 || /[\u0000-\u001f]/u.test(title)) {
    throw Error('没有可送给微软翻译的论文题名');
  }
  const account = translationCredentials('azure', 'Read');
  if (!account) throw Error('尚未设置 Azure Translator 密钥');
  if (!Object.hasOwn(endpoints, account.cloud)) throw Error('请重新选择 Azure 云环境');
  const headers = {
    'Content-Type': 'application/json',
    'Ocp-Apim-Subscription-Key': account.key,
  };
  if (account.region && account.region !== 'global') headers['Ocp-Apim-Subscription-Region'] = account.region;
  const response = await fetch(endpoints[account.cloud] + '/translate?api-version=3.0&to=zh-Hans', {
    method: 'POST',
    headers,
    body: JSON.stringify([{ Text: title }]),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  }).catch(() => { throw Error('微软翻译连接失败或超时'); });
  if (response.status === 401 || response.status === 403) {
    throw Error('微软翻译未授权，请核对 Translator 密钥、云环境及资源区域（HTTP ' + response.status + '）');
  }
  if (response.status === 429) throw Error('微软翻译用量或请求频率受限（HTTP 429）');
  if (!response.ok) throw Error('微软翻译请求失败（HTTP ' + response.status + '）');
  const result = await response.json().catch(() => { throw Error('微软翻译返回了无法读取的结果'); });
  const translated = result?.[0]?.translations?.find(item => item.to === 'zh-Hans')?.text;
  if (typeof translated !== 'string' || !/\p{Script=Han}/u.test(translated)) throw Error('微软翻译未返回中文题名');
  return { ok: true, title: translated };
}

module.exports = { azureTitle };
