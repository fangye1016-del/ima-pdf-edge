function usableTitle(value) {
  const title = String(value || '').replace(/\s+/gu, ' ').trim();
  if (title.length > 500 || /\.\.\d+$|\.pdf$|^(untitled|microsoft word|adobe|full text)/i.test(title)) return '';
  return title;
}

function originalTitle({ title, xmp, crossrefTitle }) {
  if (typeof crossrefTitle === 'string') {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = crossrefTitle.replace(/<[^>]*>/g, '');
    return { title: usableTitle(textarea.value) };
  }
  const xml = xmp && new DOMParser().parseFromString(xmp, 'text/xml');
  const dc = xml && Array.from(xml.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'title'))[0];
  const variants = dc && Array.from(dc.getElementsByTagNameNS('http://www.w3.org/1999/02/22-rdf-syntax-ns#', 'li'));
  const metadataTitle = variants?.find(item => /^(x-default|en)/i.test(item.getAttribute('xml:lang') || '')) || variants?.[0];
  const prismDoi = xml && Array.from(xml.getElementsByTagNameNS('*', 'doi'))
    .find(element => /^https?:\/\/prismstandard\.org\/namespaces\//.test(element.namespaceURI || ''));
  const identifier = xml && xml.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'identifier')[0];
  return {
    title: usableTitle(title) || usableTitle(metadataTitle?.textContent || dc?.textContent),
    doi: prismDoi?.textContent || identifier?.textContent,
  };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.action !== 'read-pdf-title' || sender.id !== chrome.runtime.id) return;
  respond(originalTitle(message));
});
