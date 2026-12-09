const el=id=>document.getElementById(id);
const escape=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const usd=a=>(Number(a??0)/1e6).toFixed(2), short=s=>s?s.slice(0,8)+'…'+s.slice(-6):'';
let state,selected=new Set(),seen=new Set(),last=null,busy=false;
async function post(path,body){const r=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data=await r.json();if(!r.ok&&!data.status)throw Error(data.error||'요청 실패');return data}
async function render(){const res=await fetch('/api/state');state=await res.json();const p=state.policy;
 el('network').textContent=state.mode==='devnet'?'Solana Devnet':'Solana / Local LiteSVM';
 el('remaining').textContent=usd(p?.remaining);el('spent').textContent=p?(p.active?'승인됨':'비활성')+'　결제 '+usd(p.spent)+' / '+usd(p.total):'승인 대기';
 for(const x of state.products)if(!seen.has(x.id)){seen.add(x.id);selected.add(x.id)}
 el('catalog').innerHTML=state.products.map(x=>'<div class="product"><header><small>'+escape(x.seller)+'</small><input aria-label="허용할 상품" type="checkbox" data-select="'+escape(x.id)+'" '+(selected.has(x.id)?'checked':'')+'></header><h3>'+escape(x.name)+'</h3><p title="'+escape(x.address)+'">'+escape(short(x.address))+'</p><footer><b>수취 '+usd(x.balance)+'</b><button data-buy="'+escape(x.id)+'">'+usd(x.price)+' 구매</button></footer></div>').join('');
 el('orders').innerHTML=state.orders.length?state.orders.map(o=>{const x=state.products.find(v=>v.id===o.productId);return '<div class="receipt"><b class="'+escape(o.status)+'">'+({paid:'정산 완료',denied:'결제 차단',pending:'확인 중'}[o.status]||'확인 중')+'</b><span>'+escape(x?.seller)+' / '+escape(x?.name)+'</span><span>'+usd(o.amount)+'</span><code title="'+escape(o.transaction)+'">'+escape(o.reason||short(o.transaction)||'확인 중')+'</code></div>'}).join(''):'<div class="empty">구매한 상품의 판매자와 거래 서명이 여기에 표시됩니다.</div>'}
async function act(fn){if(busy)return;busy=true;try{await fn();await render()}catch(e){el('notice').textContent=e.message}finally{busy=false}}
async function buy(productId,id=crypto.randomUUID()){last={id,productId};const o=await post('buy',last);el('notice').textContent=o.status==='paid'?'판매자 수취액과 거래 서명을 확인했습니다.':o.reason||o.status;await render()}
el('approve').onclick=()=>act(async()=>{await post('approve',{total:Math.round(+el('total').value*1e6),perCall:Math.round(+el('cap').value*1e6),products:[...selected],ttl:600});el('notice').textContent='선택 상품의 지출을 10분간 승인했습니다.'});
el('revoke').onclick=()=>act(async()=>{await post('revoke',{});el('notice').textContent='결제 권한을 철회했습니다.'});
el('catalog').onchange=e=>{const id=e.target.dataset.select;if(id)e.target.checked?selected.add(id):selected.delete(id)};
el('catalog').onclick=e=>{const id=e.target.dataset.buy;if(id)act(()=>buy(id))};
el('batch').onclick=()=>act(async()=>{for(const id of selected)await buy(id)});
el('retry').onclick=()=>act(async()=>{if(last){await buy(last.productId,last.id);el('notice').textContent='같은 요청 ID의 결과를 조회했습니다.'}});
el('register').onsubmit=e=>{e.preventDefault();const f=new FormData(e.target);act(async()=>{await post('register',{seller:f.get('seller'),name:f.get('name'),price:Math.round(+f.get('price')*1e6),...(f.get('address')?{payoutAddress:f.get('address')}:{})});e.target.reset();el('notice').textContent='상품이 등록되었습니다. 구매 전에 권한을 승인하세요.'})};
await render();el('notice').textContent='시연용 지갑이 준비되었습니다.';
