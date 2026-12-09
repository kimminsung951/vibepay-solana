export function loopbackOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('로컬 서비스 주소는 http://127.0.0.1:포트 형식이어야 합니다.');
  }
  return url.origin;
}

// A merchant response is external input. Limit the decoded body, including chunked responses.
export async function readMerchantJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 32_768) throw new Error('판매자 응답이 32 KiB를 초과했습니다.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
