const fs = require('fs');

async function testFlow() {
  // 1. Get session
  let t0 = Date.now();
  let sessionRes = await fetch('https://rmsoftkisokprint.vercel.app/api/customer/session');
  let cookies = sessionRes.headers.getSetCookie ? sessionRes.headers.getSetCookie().join('; ') : sessionRes.headers.get('set-cookie');
  let sessionData = await sessionRes.json();
  console.log('1. Session took:', Date.now() - t0, 'ms. CSRF:', sessionData.csrfToken, 'Cookies:', cookies);

  // 2. Upload PDF
  t0 = Date.now();
  const fileBytes = fs.readFileSync('speed-print/storage/uploads/4ab3bdc6-0494-4653-bc7f-ead11000f2f5.pdf');
  const formData = new FormData();
  formData.append('pdf', new Blob([fileBytes], { type: 'application/pdf' }), 'test.pdf');

  let uploadRes = await fetch('https://rmsoftkisokprint.vercel.app/api/customer/upload-pdf', {
    method: 'POST',
    headers: {
      'X-CSRF-Token': sessionData.csrfToken,
      'Cookie': cookies
    },
    body: formData
  });
  let uploadData = await uploadRes.json();
  console.log('2. Upload took:', Date.now() - t0, 'ms', uploadData);

  if (!uploadData.orderUuid) return;

  // 3. Calculate price
  t0 = Date.now();
  let calcRes = await fetch('https://rmsoftkisokprint.vercel.app/api/print/calculate-price', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': sessionData.csrfToken,
      'Cookie': cookies
    },
    body: JSON.stringify({
      orderUuid: uploadData.orderUuid,
      pageRangeSpec: 'all',
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1
    })
  });
  let calcData = await calcRes.json();
  console.log('3. Calculate price took:', Date.now() - t0, 'ms', calcData?.totalAmount);

  // 4. Create cash order
  t0 = Date.now();
  let cashRes = await fetch('https://rmsoftkisokprint.vercel.app/api/payment/create-cash-order', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': sessionData.csrfToken,
      'Cookie': cookies
    },
    body: JSON.stringify({
      orderUuid: uploadData.orderUuid,
      colorMode: 'bw',
      paperSize: 'A4',
      sides: 'single',
      copies: 1,
      pageRangeSpec: 'all'
    })
  });
  let cashData = await cashRes.json();
  console.log('4. Cash order took:', Date.now() - t0, 'ms', cashData?.cashCode, 'autoPrinted:', cashData?.autoPrinted);
}
testFlow().catch(console.error);
