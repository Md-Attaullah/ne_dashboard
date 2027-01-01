const charts = {};
let RAW = { invoices: [], items: [], wholesale: [], retail: [] };
let lastFilteredInvoices = [];

function fmtINR(n){
  if(n===null||n===undefined||isNaN(n)) return '&mdash;'.replace('&mdash;','\u2014');
  return '\u20b9' + Math.round(n).toLocaleString('en-IN');
}
function num(v){
  if(v===undefined||v===null||v==='') return 0;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g,''));
  return isNaN(n) ? 0 : n;
}
function cleanFlag(f){
  return (f||'Unknown').toString().replace(/^[^\w]*/, '').trim() || 'Unknown';
}
function cleanSaleType(t){
  const s = (t||'').toString().trim();
  return s || 'Unknown';
}
function cleanPayment(t){
  const s = (t||'').toString().trim();
  return s || 'Unknown';
}
const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
let MONTH_ORDER = [];            // e.g. ['Nov 2026','Dec 2026','Jan 2027'], oldest first
let invoicesByMonth = new Map(); // grouped once per load
let itemsByMonth = new Map();
const dateCache = new Map();

function monthKey(d){ return `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`; }
function monthParts(key){
  const [name, year] = String(key).split(' ');
  return { month: MONTH_NAMES.indexOf(name), year: Number(year) };
}
function invoicesOf(m){ return invoicesByMonth.get(m) || []; }
function itemsOf(m){ return itemsByMonth.get(m) || []; }
function groupByMonth(rows){
  const map = new Map();
  rows.forEach(r => {
    if(!r['Month']) return;
    if(!map.has(r['Month'])) map.set(r['Month'], []);
    map.get(r['Month']).push(r);
  });
  return map;
}

// Rebuild 'Month' from the invoice date so each year stays separate
function prepareMonths(){
  const byInvoice = new Map();
  const months = new Map();
  RAW.invoices.forEach(r => {
    const d = parseInvoiceDate(r['Date']);
    r['Month'] = d ? monthKey(d) : '';
    if(d){
      months.set(r['Month'], d.getFullYear()*12 + d.getMonth());
      if(r['Invoice']) byInvoice.set(r['Invoice'], r['Month']);
    }
  });
  RAW.items.forEach(r => {
    const d = parseInvoiceDate(r['Date']);
    r['Month'] = byInvoice.get(r['Invoice #'] || r['Invoice']) || (d ? monthKey(d) : '');
  });
  MONTH_ORDER = [...months.keys()].sort((a,b) => months.get(a) - months.get(b));
  invoicesByMonth = groupByMonth(RAW.invoices);
  itemsByMonth = groupByMonth(RAW.items);
}
const MARGIN_RATES = { Wholesale: 0.10, Retail: 0.35 };

// Segment-specific retention thresholds (days since last purchase)
const RETENTION_THRESHOLDS = {
  Wholesale: { active: 30, attention: 60 }, // <30 Active, <60 Attention, 60+ High Risk
  Retail:    { active: 60, attention: 90 }, // <60 Active, <90 Attention, 90+ High Risk
};
function classifyRetentionStatus(saleType, gapDays){
  const t = RETENTION_THRESHOLDS[saleType] || RETENTION_THRESHOLDS.Retail;
  const g = num(gapDays);
  if(g < t.active) return 'Active';
  if(g < t.attention) return 'Attention';
  return 'High Risk';
}

function parseInvoiceDate(str){
  if(!dateCache.has(str)) dateCache.set(str, parseDateText(str));
  const d = dateCache.get(str);
  return d ? new Date(d.getTime()) : null;
}

function parseDateText(str){
  if(!str) return null;
  str = String(str).trim();
  const monthMap = {Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11};

  // DD-Mon-YYYY or DD Mon YYYY (e.g. "02-Aug-2026")
  let m = str.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[\s-](\d{4})$/);
  if(m && monthMap[m[2]] !== undefined) return new Date(parseInt(m[3]), monthMap[m[2]], parseInt(m[1]));

  // ISO YYYY-MM-DD (parsed as LOCAL midnight, avoiding the native UTC-midnight pitfall)
  m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  if(m) return new Date(parseInt(m[1]), parseInt(m[2])-1, parseInt(m[3]));

  // Numeric DD/MM/YYYY or DD-MM-YYYY (day-first, since this is an Indian dataset)
  m = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if(m){
    const day = parseInt(m[1]), month = parseInt(m[2]);
    if(month >= 1 && month <= 12) return new Date(parseInt(m[3]), month-1, day);
  }

  // Fallback: let the browser try (least reliable for ambiguous formats)
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function destroy(id){ if(charts[id]){ charts[id].destroy(); delete charts[id]; } }

// Google's gviz CSV endpoint doesn't send CORS headers, so fetch() always fails
// cross-origin. JSONP (a <script> tag) is not subject to CORS, so we use that instead.
function fetchSheet(sheetId, sheetName){
  return new Promise((resolve, reject) => {
    const cbName = 'gsCallback_' + Math.random().toString(36).slice(2);
    const timeoutId = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out loading "${sheetName}". Check the Sheet ID and that it's shared as "Anyone with the link".`));
    }, 15000);

    function cleanup(){
      clearTimeout(timeoutId);
      delete window[cbName];
      if(script.parentNode) script.parentNode.removeChild(script);
    }

    window[cbName] = function(response){
      cleanup();
      try{
        if(response.status === 'error'){
          const msg = (response.errors && response.errors[0] && response.errors[0].detailed_message) || `Tab "${sheetName}" not found.`;
          reject(new Error(msg));
          return;
        }
        const cols = response.table.cols.map(c => c.label || c.id || '');
        const rows = response.table.rows.map(row => {
          const obj = {};
          cols.forEach((label, i) => {
            const cell = row.c && row.c[i];
            if(!cell){ obj[label] = ''; return; }
            obj[label] = (cell.f !== undefined && cell.f !== null) ? cell.f : (cell.v !== undefined && cell.v !== null ? cell.v : '');
          });
          return obj;
        }).filter(r => Object.values(r).some(v => v !== ''));
        resolve(rows);
      } catch(e){ reject(e); }
    };

    const script = document.createElement('script');
    script.src = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:json;responseHandler:${cbName}&sheet=${encodeURIComponent(sheetName)}`;
    script.onerror = () => {
      cleanup();
      reject(new Error(`Could not load "${sheetName}". Check the Sheet ID and that sharing is set to "Anyone with the link".`));
    };
    document.body.appendChild(script);
  });
}

async function loadAll(){
  const sheetId = document.getElementById('sheetId').value.trim();
  const statusEl = document.getElementById('status');
  statusEl.textContent = 'Fetching\u2026';
  statusEl.className = 'status-wait';

  try{
    const [invoices, items, wholesale, retail] = await Promise.all([
      fetchSheet(sheetId, 'Clean_Invoices'),
      fetchSheet(sheetId, 'Clean_Items'),
      fetchSheet(sheetId, 'Wholesale_list'),
      fetchSheet(sheetId, 'Retail_list'),
    ]);
    RAW = { invoices, items, wholesale, retail };
    prepareMonths();
    initFilters();
    applyFilters();
    renderTrends();
    renderCallList();
    renderSuddenDropAlert();
    renderAboutToHighRisk();
    renderRepeatSplit();
    renderAvgGap();
    renderCohortChart();
    renderChurnAcquisitionTrend();
    renderMixTrendChart();
    renderVisitMixChart();
    renderWinback();
    renderWinbackTrend();
    renderWholesaleTable();
    renderRetailTable();
    initCompareTab();
    statusEl.textContent = `Loaded \u2713 (${invoices.length} invoices)`;
    statusEl.className = 'status-ok';
  } catch(err){
    statusEl.textContent = 'Error: ' + err.message;
    statusEl.className = 'status-err';
    console.error(err);
  }
}

function waLink(phone, name){
  const digits = String(phone||'').replace(/\D/g,'');
  const withCountry = digits.length===10 ? '91'+digits : digits;
  const msg = encodeURIComponent(`Hi ${name||'there'}, this is Nusrat Enterprises. We miss seeing you at the store! Do drop by soon 😊`);
  return `https://wa.me/${withCountry}?text=${msg}`;
}
function waButton(phone, name){
  if(!phone) return '';
  return `<a class="wa-btn" href="${waLink(phone,name)}" target="_blank" rel="noopener">&#128172; WA</a>`;
}
function callButton(phone){
  if(!phone) return '';
  const digits = String(phone).replace(/\D/g,'');
  return `<a class="call-btn" href="tel:${digits}">&#128222; Call</a>`;
}
function isSameDay(d1, d2){
  return d1 && d2 && d1.getFullYear()===d2.getFullYear() && d1.getMonth()===d2.getMonth() && d1.getDate()===d2.getDate();
}

let activeMonths = new Set(); // month names; empty = all
let activeYears = new Set();  // years; empty = all

function presentYears(){ return [...new Set(MONTH_ORDER.map(k => monthParts(k).year))]; }
function presentMonthNames(){
  const keys = MONTH_ORDER.filter(k => !activeYears.size || activeYears.has(monthParts(k).year));
  return MONTH_NAMES.filter(n => keys.some(k => k.startsWith(n + ' ')));
}
function periodMatches(key){
  if(!activeYears.size && !activeMonths.size) return true;
  if(!key) return false;
  const [name, year] = key.split(' ');
  return (!activeYears.size || activeYears.has(Number(year))) && (!activeMonths.size || activeMonths.has(name));
}
function renderPeriodChips(){
  const chip = (on, call, text) => `<span class="month-chip${on ? ' active' : ''}" onclick="${call}">${text}</span>`;
  document.getElementById('yearChips').innerHTML = presentYears().map(y => chip(activeYears.has(y), `toggleYear(${y})`, y)).join('');
  document.getElementById('monthChips').innerHTML = presentMonthNames().map(m => chip(activeMonths.has(m), `toggleMonth('${m}')`, m)).join('');
}
function toggleYear(y){
  activeYears.has(y) ? activeYears.delete(y) : activeYears.add(y);
  const available = presentMonthNames();
  const kept = [...activeMonths].filter(m => available.includes(m));
  // if none of the chosen months exist in these years, pick the latest one
  activeMonths = new Set(kept.length || !activeMonths.size ? kept : available.slice(-1));
  renderPeriodChips();
  applyFilters();
}

function initFilters(){
  // Year and month chips: default to the latest month of the latest year
  const latest = MONTH_ORDER[MONTH_ORDER.length-1];
  activeYears = latest ? new Set([monthParts(latest).year]) : new Set();
  activeMonths = latest ? new Set([latest.split(' ')[0]]) : new Set();
  renderPeriodChips();

  // Payment modes
  const payments = [...new Set(RAW.invoices.map(r => cleanPayment(r['Payment Mode'])).filter(Boolean))];
  const paySel = document.getElementById('filterPayment');
  paySel.innerHTML = '<option value="All">All</option>' + payments.map(p => `<option value="${p}">${p}</option>`).join('');

  // Retention status (computed consistently from Gap days, not the sheet's raw Flag text)
  const flagSel = document.getElementById('filterFlag');
  flagSel.innerHTML = '<option value="All">All</option>' +
    ['Active','Attention','High Risk'].map(f => `<option value="${f}">${f}</option>`).join('');

  // Date range bounds
  const dates = RAW.invoices.map(r => parseInvoiceDate(r['Date'])).filter(Boolean).sort((a,b)=>a-b);
  if(dates.length){
    document.getElementById('filterFrom').min = dates[0].toISOString().slice(0,10);
    document.getElementById('filterFrom').max = dates[dates.length-1].toISOString().slice(0,10);
    document.getElementById('filterTo').min = dates[0].toISOString().slice(0,10);
    document.getElementById('filterTo').max = dates[dates.length-1].toISOString().slice(0,10);
  }

  // Event listeners (idempotent thanks to onchange overwrite pattern below)
  document.getElementById('filterSaleType').onchange = applyFilters;
  document.getElementById('filterPayment').onchange = applyFilters;
  document.getElementById('filterFrom').onchange = applyFilters;
  document.getElementById('filterTo').onchange = applyFilters;
  document.getElementById('filterCustType').onchange = applyCustomerFilters;
  document.getElementById('filterFlag').onchange = applyCustomerFilters;
  document.getElementById('filterSearch').oninput = applyCustomerFilters;
}

function toggleMonth(m){
  activeMonths.has(m) ? activeMonths.delete(m) : activeMonths.add(m);
  renderPeriodChips();
  applyFilters();
}

function resetSalesFilters(){
  activeMonths = new Set();
  activeYears = new Set();
  renderPeriodChips();
  document.getElementById('filterSaleType').value = 'All';
  document.getElementById('filterPayment').value = 'All';
  document.getElementById('filterFrom').value = '';
  document.getElementById('filterTo').value = '';
  applyFilters();
}

function resetCustomerFilters(){
  document.getElementById('filterCustType').value = 'All';
  document.getElementById('filterFlag').value = 'All';
  document.getElementById('filterSearch').value = '';
  applyCustomerFilters();
}

function applyFilters(){
  if(!RAW.invoices.length && !RAW.items.length){ applyCustomerFilters(); return; }

  const saleType = document.getElementById('filterSaleType').value;
  const payment = document.getElementById('filterPayment').value;
  const fromVal = document.getElementById('filterFrom').value;
  const toVal = document.getElementById('filterTo').value;
  const fromDate = fromVal ? new Date(fromVal) : null;
  const toDate = toVal ? new Date(toVal) : null;

  const filteredInvoices = RAW.invoices.filter(r => {
    if(!periodMatches(r['Month'])) return false;
    if(saleType !== 'All' && cleanSaleType(r['Sale Type']) !== saleType) return false;
    if(payment !== 'All' && cleanPayment(r['Payment Mode']) !== payment) return false;
    const d = parseInvoiceDate(r['Date']);
    if(fromDate && d && d < fromDate) return false;
    if(toDate && d && d > toDate) return false;
    return true;
  });

  const filteredItems = RAW.items.filter(r => {
    if(!periodMatches(r['Month'])) return false;
    if(saleType !== 'All' && cleanSaleType(r['Sale Type']) !== saleType) return false;
    return true;
  });

  renderMonthChart(filteredInvoices);
  renderTypeChart(filteredInvoices);
  renderItemChart(filteredItems);
  renderItemCountChart(filteredItems);
  renderPaymentChart(filteredInvoices);
  renderDowChart(filteredInvoices);
  renderDomChart(filteredInvoices);
  renderDomCustomerChart(filteredInvoices);
  lastFilteredInvoices = filteredInvoices;
  renderHeatmap(filteredInvoices);
  renderBundles(filteredItems);
  renderDateRange(filteredInvoices);
  renderSalesKPIs(filteredInvoices, filteredItems);

  document.getElementById('salesResultNote').textContent =
    `Showing ${filteredInvoices.length} of ${RAW.invoices.length} invoices, ${filteredItems.length} of ${RAW.items.length} line items`;

  const monthLabel = `${activeMonths.size ? [...activeMonths].join(', ') : 'All months'} | ${activeYears.size ? [...activeYears].join(', ') : 'All years'}`;
  const summaryParts = [monthLabel];
  if(saleType !== 'All') summaryParts.push(saleType);
  if(payment !== 'All') summaryParts.push(payment);
  if(fromVal || toVal) summaryParts.push(`${fromVal||'\u2026'} \u2192 ${toVal||'\u2026'}`);
  document.getElementById('salesFilterSummary').textContent = summaryParts.join(' \u00b7 ');

  applyCustomerFilters();
}

function applyCustomerFilters(){
  const custType = document.getElementById('filterCustType').value;
  const flag = document.getElementById('filterFlag').value;
  const search = document.getElementById('filterSearch').value.trim().toLowerCase();

  const matches = (r, type) => {
    if(flag !== 'All' && classifyRetentionStatus(type, r['Gap']) !== flag) return false;
    if(search && !(r['Name']||'').toLowerCase().includes(search)) return false;
    return true;
  };

  const wholesaleForChart = (custType === 'Retail') ? [] : RAW.wholesale.filter(r => matches(r, 'Wholesale'));
  const retailForChart = (custType === 'Wholesale') ? [] : RAW.retail.filter(r => matches(r, 'Retail'));

  const visitCounts = {};
  RAW.invoices.forEach(r => {
    const p = normPhone(r['Phone']);
    if(p) visitCounts[p] = (visitCounts[p]||0) + 1;
  });

  let combined = [
    ...wholesaleForChart.map(r => ({...r, __type:'Wholesale', __visits: visitCounts[normPhone(r['Phone'])] || 0, __status: classifyRetentionStatus('Wholesale', r['Gap'])})),
    ...retailForChart.map(r => ({...r, __type:'Retail', __visits: visitCounts[normPhone(r['Phone'])] || 0, __status: classifyRetentionStatus('Retail', r['Gap'])})),
  ];

  // Default order: highest lifetime sale first. Click a table column header to change it.
  combined.sort((a,b) => num(b['Sale']) - num(a['Sale']));

  renderTopCustomers(combined);

  document.getElementById('custResultNote').textContent =
    `Showing ${combined.length} of ${RAW.wholesale.length + RAW.retail.length} customers`;

  const custSummaryParts = [];
  custSummaryParts.push(custType === 'All' ? 'All types' : custType);
  if(flag !== 'All') custSummaryParts.push(flag);
  if(search) custSummaryParts.push(`\u201c${search}\u201d`);
  document.getElementById('custFilterSummary').textContent = custSummaryParts.join(' \u00b7 ');
}

function renderDateRange(invoices){
  const dates = invoices.map(r => r['Date']).filter(Boolean);
  const el = document.getElementById('dateRange');
  if(!dates.length){ el.textContent = 'No invoices match the current filters'; return; }
  el.innerHTML = `<span>\ud83d\udccb Showing: ${dates[0]} \u2014 ${dates[dates.length-1]}</span><span>\u00b7</span><span>${invoices.length} invoices</span>`;
}

function renderSalesKPIs(invoices, items){
  const totalSales = invoices.reduce((s,r) => s + num(r['Paid']), 0);
  const totalProducts = items.reduce((s,r) => s + num(r['Qty']), 0);
  const today = new Date();
  const todaySales = invoices.reduce((s,r) => {
    const d = parseInvoiceDate(r['Date']);
    return isSameDay(d, today) ? s + num(r['Paid']) : s;
  }, 0);
  const uniqueCustomers = new Set(invoices.map(r => normName(r['Customer'])).filter(Boolean));
  document.getElementById('kpiSales').textContent = fmtINR(totalSales);
  document.getElementById('kpiProducts').textContent = Math.round(totalProducts).toLocaleString('en-IN');
  document.getElementById('kpiToday').textContent = fmtINR(todaySales);
  document.getElementById('kpiCustomers').textContent = uniqueCustomers.size.toLocaleString('en-IN');
  renderProfitPanel(invoices, totalSales);
}

function renderProfitPanel(invoices, totalSales){
  let wholesaleProfit = 0, retailProfit = 0;
  invoices.forEach(r => {
    const type = cleanSaleType(r['Sale Type']);
    const paid = num(r['Paid']);
    if(type === 'Wholesale') wholesaleProfit += paid * MARGIN_RATES.Wholesale;
    else if(type === 'Retail') retailProfit += paid * MARGIN_RATES.Retail;
  });
  const totalProfit = wholesaleProfit + retailProfit;
  const marginPct = totalSales > 0 ? (totalProfit / totalSales) * 100 : 0;

  document.getElementById('kpiProfit').textContent = fmtINR(totalProfit);
  document.getElementById('kpiProfitWholesale').textContent = fmtINR(wholesaleProfit);
  document.getElementById('kpiProfitRetail').textContent = fmtINR(retailProfit);
  document.getElementById('kpiMarginPct').textContent = marginPct.toFixed(1) + '%';
}

function trendHTML(pct, compareLabel){
  const label = compareLabel || 'vs best month';
  if(pct === null) return '<span class="trend-flat">No prior data</span>';
  if(Math.abs(pct) < 0.5) return `<span class="trend-flat">&#9679; matches ${label}</span>`;
  const dir = pct > 0 ? 'up' : 'down';
  const arrow = pct > 0 ? '&#9650;' : '&#9660;';
  return `<span class="trend-${dir}">${arrow} ${Math.abs(pct).toFixed(0)}% ${label}</span>`;
}

function renderTrends(){
  // Always based on the FULL unfiltered dataset, so trend context stays stable regardless of filters
  const monthsPresent = MONTH_ORDER.filter(m => invoicesByMonth.has(m));
  if(monthsPresent.length < 2){
    document.getElementById('trendSales').innerHTML = '';
    document.getElementById('trendProducts').innerHTML = '';
  } else {
    const latest = monthsPresent[monthsPresent.length-1];
    const priorMonths = monthsPresent.slice(0, -1);

    const latestTotal = invoicesOf(latest).reduce((s,r)=>s+num(r['Paid']),0);
    const latestQty = itemsOf(latest).reduce((s,r)=>s+num(r['Qty']),0);

    let bestSalesMonth = null, bestSalesVal = -1;
    let bestQtyMonth = null, bestQtyVal = -1;
    priorMonths.forEach(m => {
      const salesVal = invoicesOf(m).reduce((s,r)=>s+num(r['Paid']),0);
      const qtyVal = itemsOf(m).reduce((s,r)=>s+num(r['Qty']),0);
      if(salesVal > bestSalesVal){ bestSalesVal = salesVal; bestSalesMonth = m; }
      if(qtyVal > bestQtyVal){ bestQtyVal = qtyVal; bestQtyMonth = m; }
    });

    const salesPct = bestSalesVal > 0 ? ((latestTotal-bestSalesVal)/bestSalesVal)*100 : null;
    const qtyPct = bestQtyVal > 0 ? ((latestQty-bestQtyVal)/bestQtyVal)*100 : null;
    document.getElementById('trendSales').innerHTML = trendHTML(salesPct, bestSalesMonth ? `vs best month (${bestSalesMonth})` : null);
    document.getElementById('trendProducts').innerHTML = trendHTML(qtyPct, bestQtyMonth ? `vs best month (${bestQtyMonth})` : null);
  }

  // Today vs same weekday last week
  const today = new Date();
  const lastWeek = new Date(today); lastWeek.setDate(lastWeek.getDate()-7);
  const todayTotal = RAW.invoices.reduce((s,r)=>{
    const d = parseInvoiceDate(r['Date']);
    return isSameDay(d, today) ? s + num(r['Paid']) : s;
  }, 0);
  const lastWeekTotal = RAW.invoices.reduce((s,r)=>{
    const d = parseInvoiceDate(r['Date']);
    return isSameDay(d, lastWeek) ? s + num(r['Paid']) : s;
  }, 0);
  if(lastWeekTotal > 0){
    const pct = ((todayTotal-lastWeekTotal)/lastWeekTotal)*100;
    const dir = pct > 0 ? 'up' : (pct < 0 ? 'down' : 'flat');
    const arrow = pct > 0 ? '&#9650;' : (pct < 0 ? '&#9660;' : '&#9679;');
    document.getElementById('trendToday').innerHTML = `<span class="trend-${dir}">${arrow} ${Math.abs(pct).toFixed(0)}% vs same day last week</span>`;
  } else {
    document.getElementById('trendToday').innerHTML = '<span class="trend-flat">vs same day last week: no data</span>';
  }
}

function renderMonthChart(invoices){
  const byMonth = {};
  invoices.forEach(r => {
    const m = r['Month'] || 'Unknown';
    byMonth[m] = (byMonth[m]||0) + num(r['Paid']);
  });
  const labels = Object.keys(byMonth).sort((a,b) => MONTH_ORDER.indexOf(a) - MONTH_ORDER.indexOf(b));
  const data = labels.map(l => byMonth[l]);

  destroy('monthChart');
  charts.monthChart = new Chart(document.getElementById('monthChart'), {
    type:'bar',
    data:{ labels, datasets:[{ label:'Sales (\u20b9)', data, backgroundColor:'#1c2b4a' }] },
    options:{
      responsive:true,
      plugins:{legend:{display:false}},
      scales:{ y:{ ticks:{ callback:v=>'\u20b9'+v.toLocaleString('en-IN') } } },
      onClick:(evt, elements) => {
        if(!elements.length) return;
        const idx = elements[0].index;
        const label = labels[idx];
        const invoicesForMonth = invoices.filter(r => r['Month']===label);
        showDrilldown(label, invoicesForMonth);
      }
    }
  });
}

function renderTypeChart(invoices){
  const byType = {};
  invoices.forEach(r => {
    const t = cleanSaleType(r['Sale Type']);
    byType[t] = (byType[t]||0) + num(r['Paid']);
  });
  destroy('typeChart');
  charts.typeChart = new Chart(document.getElementById('typeChart'), {
    type:'doughnut',
    data:{ labels:Object.keys(byType), datasets:[{ data:Object.values(byType), backgroundColor:['#a13d3d','#d99a2b','#1c2b4a'] }] },
    options:{ responsive:true, plugins:{legend:{position:'bottom'}} }
  });
}

function renderItemChart(items){
  const byItem = {};
  items.forEach(r => {
    const t = r['Type'] || 'Unknown';
    byItem[t] = (byItem[t]||0) + num(r['Amount']);
  });
  const sorted = Object.entries(byItem).sort((a,b)=>b[1]-a[1]).slice(0,10);
  destroy('itemChart');
  const canvasEl = document.getElementById('itemChart');
  charts.itemChart = new Chart(canvasEl, {
    type:'bar',
    data:{ labels: sorted.map(x=>x[0]), datasets:[{ label:'Revenue (\u20b9)', data: sorted.map(x=>x[1]), backgroundColor:'#d99a2b' }] },
    options:{
      indexAxis:'y', responsive:true, maintainAspectRatio:false,
      plugins:{legend:{display:false}},
      scales:{ y:{ ticks:{ autoSkip:false } } }
    }
  });
}

function renderItemCountChart(items){
  const byItem = {};
  items.forEach(r => {
    const t = r['Type'] || 'Unknown';
    byItem[t] = (byItem[t]||0) + num(r['Qty']);
  });
  const sorted = Object.entries(byItem).sort((a,b)=>b[1]-a[1]).slice(0,10);
  destroy('itemCountChart');
  const canvasEl2 = document.getElementById('itemCountChart');
  charts.itemCountChart = new Chart(canvasEl2, {
    type:'bar',
    data:{ labels: sorted.map(x=>x[0]), datasets:[{ label:'Units Sold', data: sorted.map(x=>x[1]), backgroundColor:'#5b7290' }] },
    options:{
      indexAxis:'y', responsive:true, maintainAspectRatio:false,
      plugins:{legend:{display:false}},
      scales:{ x:{ ticks:{ precision:0 } }, y:{ ticks:{ autoSkip:false } } }
    }
  });
}

function renderPaymentChart(invoices){
  const byMode = {};
  invoices.forEach(r => {
    const m = cleanPayment(r['Payment Mode']);
    byMode[m] = (byMode[m]||0) + num(r['Paid']);
  });
  destroy('paymentChart');
  charts.paymentChart = new Chart(document.getElementById('paymentChart'), {
    type:'pie',
    data:{ labels:Object.keys(byMode), datasets:[{ data:Object.values(byMode), backgroundColor:['#1c2b4a','#a13d3d','#d99a2b','#6b6250','#8a9a8a'] }] },
    options:{ responsive:true, plugins:{legend:{position:'bottom'}} }
  });
}

function renderFlagChart(canvasId, list){
  const byFlag = {};
  list.forEach(r => {
    const f = cleanFlag(r['Flag']);
    byFlag[f] = (byFlag[f]||0) + 1;
  });
  destroy(canvasId);
  charts[canvasId] = new Chart(document.getElementById(canvasId), {
    type:'bar',
    data:{ labels:Object.keys(byFlag), datasets:[{ label:'Customers', data:Object.values(byFlag), backgroundColor:'#a13d3d' }] },
    options:{ responsive:true, plugins:{legend:{display:false}}, scales:{ y:{ ticks:{ precision:0 } } } }
  });
}

function normPhone(phone){
  return String(phone||'').replace(/\D/g,'');
}

let lastCustomerList = [];
let customerSortState = { col:null, dir:0 };

function renderTopCustomers(list){
  lastCustomerList = list;
  customerSortState = { col:null, dir:0 };
  updateSortIndicators('topCustTable', null, 0);
  renderTopCustomersRows(list);
}

function renderTopCustomersRows(list){
  const tbody = document.querySelector('#topCustTable tbody');
  if(!list.length){
    tbody.innerHTML = '<tr><td colspan="9" class="empty-note">No customers match the current filters.</td></tr>';
    return;
  }
  const shown = list.slice(0,30);
  tbody.innerHTML = shown.map((r, i) => {
    const nameEsc = (r['Name']||'').replace(/'/g,"\\'");
    const visits = r.__visits || 0;
    const status = r.__status || classifyRetentionStatus(r.__type, r['Gap']);
    const statusClass = status === 'Active' ? 'status-active' : status === 'Attention' ? 'status-attention' : status === 'High Risk' ? 'status-highrisk' : '';
    return `
    <tr>
      <td class="num-cell">${i+1}</td>
      <td><span class="cust-name-link" onclick="showTimeline('${nameEsc}')">${r['Name'] || '—'}</span></td>
      <td class="num-cell">${r['Phone'] || '—'}${waButton(r['Phone'], r['Name'])}</td>
      <td>${r.__type}</td>
      <td class="num-cell">${fmtINR(num(r['Sale']))}</td>
      <td>${r['Last Purchase Date'] || r['Last_purchase_date'] || '—'}</td>
      <td class="num-cell">${r['Gap'] || '—'}</td>
      <td><span class="status-badge ${statusClass}">${status}</span></td>
      <td class="num-cell">${visits}</td>
    </tr>
  `;
  }).join('') + (list.length > 30 ? `<tr><td colspan="9" class="empty-note">+ ${list.length-30} more matching customers (refine filters to narrow down)</td></tr>` : '');
}

function updateSortIndicators(tableId, activeCol, dir){
  document.querySelectorAll(`#${tableId} thead th[data-col]`).forEach(th => {
    th.classList.remove('sort-asc','sort-desc');
    if(dir && th.dataset.col === activeCol){
      th.classList.add(dir === 1 ? 'sort-asc' : 'sort-desc');
    }
  });
}

const CUSTOMER_SORT_GETTERS = {
  name: r => (r['Name']||'').toLowerCase(),
  phone: r => normPhone(r['Phone']),
  type: r => r.__type || '',
  sale: r => num(r['Sale']),
  lastpurchase: r => {
    const d = parseInvoiceDate(r['Last Purchase Date'] || r['Last_purchase_date']);
    return d ? d.getTime() : 0;
  },
  gap: r => num(r['Gap']),
  status: r => r.__status || '',
  visits: r => r.__visits || 0,
};

function sortCustomerTable(col){
  if(customerSortState.col === col){
    customerSortState.dir = (customerSortState.dir + 1) % 3;
  } else {
    customerSortState.col = col;
    customerSortState.dir = 1;
  }
  updateSortIndicators('topCustTable', col, customerSortState.dir);

  if(customerSortState.dir === 0){
    renderTopCustomersRows(lastCustomerList);
    return;
  }
  const getter = CUSTOMER_SORT_GETTERS[col];
  const sorted = [...lastCustomerList].sort((a,b) => {
    const va = getter(a), vb = getter(b);
    if(va < vb) return customerSortState.dir === 1 ? -1 : 1;
    if(va > vb) return customerSortState.dir === 1 ? 1 : -1;
    return 0;
  });
  renderTopCustomersRows(sorted);
}

const SEGMENT_SORT_GETTERS = {
  name: r => (r['Name']||'').toLowerCase(),
  phone: r => normPhone(r['Phone']),
  sale: r => num(r['Sale']),
  lastpurchase: r => {
    const d = parseInvoiceDate(r['Last Purchase Date'] || r['Last_purchase_date']);
    return d ? d.getTime() : 0;
  },
  gap: r => num(r['Gap']),
  status: r => r.__status || '',
  visits: r => r.__visits || 0,
};

function buildSegmentList(saleType){
  const source = saleType === 'Wholesale' ? RAW.wholesale : RAW.retail;
  const visitCounts = {};
  RAW.invoices.forEach(r => {
    const p = normPhone(r['Phone']);
    if(p) visitCounts[p] = (visitCounts[p]||0) + 1;
  });
  return source.map(r => ({
    ...r,
    __type: saleType,
    __visits: visitCounts[normPhone(r['Phone'])] || 0,
    __status: classifyRetentionStatus(saleType, r['Gap']),
  })).sort((a,b) => num(b['Sale']) - num(a['Sale']));
}

function renderSegmentRows(tableId, list){
  const tbody = document.querySelector(`#${tableId} tbody`);
  if(!list.length){
    tbody.innerHTML = '<tr><td colspan="8" class="empty-note">No customers found.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((r, i) => {
    const nameEsc = (r['Name']||'').replace(/'/g,"\\'");
    const status = r.__status || 'Unknown';
    const statusClass = status === 'Active' ? 'status-active' : status === 'Attention' ? 'status-attention' : status === 'High Risk' ? 'status-highrisk' : '';
    return `
    <tr>
      <td class="num-cell">${i+1}</td>
      <td><span class="cust-name-link" onclick="showTimeline('${nameEsc}')">${r['Name'] || '—'}</span></td>
      <td class="num-cell">${r['Phone'] || '—'}${waButton(r['Phone'], r['Name'])}</td>
      <td class="num-cell">${fmtINR(num(r['Sale']))}</td>
      <td>${r['Last Purchase Date'] || r['Last_purchase_date'] || '—'}</td>
      <td class="num-cell">${r['Gap'] || '—'}</td>
      <td><span class="status-badge ${statusClass}">${status}</span></td>
      <td class="num-cell">${r.__visits}</td>
    </tr>
  `;
  }).join('');
}

let lastWholesaleList = [];
let wholesaleSortState = { col:null, dir:0 };

function renderWholesaleTable(){
  lastWholesaleList = buildSegmentList('Wholesale');
  wholesaleSortState = { col:null, dir:0 };
  updateSortIndicators('wholesaleTable', null, 0);
  renderSegmentRows('wholesaleTable', lastWholesaleList);
  const note = document.getElementById('wholesaleResultNote');
  if(note) note.textContent = `Showing all ${lastWholesaleList.length} wholesale customers.`;
}

function sortWholesaleTable(col){
  if(wholesaleSortState.col === col){
    wholesaleSortState.dir = (wholesaleSortState.dir + 1) % 3;
  } else {
    wholesaleSortState.col = col;
    wholesaleSortState.dir = 1;
  }
  updateSortIndicators('wholesaleTable', col, wholesaleSortState.dir);
  if(wholesaleSortState.dir === 0){
    renderSegmentRows('wholesaleTable', lastWholesaleList);
    return;
  }
  const getter = SEGMENT_SORT_GETTERS[col];
  const sorted = [...lastWholesaleList].sort((a,b) => {
    const va = getter(a), vb = getter(b);
    if(va < vb) return wholesaleSortState.dir === 1 ? -1 : 1;
    if(va > vb) return wholesaleSortState.dir === 1 ? 1 : -1;
    return 0;
  });
  renderSegmentRows('wholesaleTable', sorted);
}

let lastRetailList = [];
let retailSortState = { col:null, dir:0 };

function renderRetailTable(){
  const fullList = buildSegmentList('Retail');
  lastRetailList = fullList.slice(0, 50);
  retailSortState = { col:null, dir:0 };
  updateSortIndicators('retailTable', null, 0);
  renderSegmentRows('retailTable', lastRetailList);
  const note = document.getElementById('retailResultNote');
  if(note) note.textContent = `Showing top 50 of ${fullList.length} retail customers, by lifetime sale.`;
}

function sortRetailTable(col){
  if(retailSortState.col === col){
    retailSortState.dir = (retailSortState.dir + 1) % 3;
  } else {
    retailSortState.col = col;
    retailSortState.dir = 1;
  }
  updateSortIndicators('retailTable', col, retailSortState.dir);
  if(retailSortState.dir === 0){
    renderSegmentRows('retailTable', lastRetailList);
    return;
  }
  const getter = SEGMENT_SORT_GETTERS[col];
  const sorted = [...lastRetailList].sort((a,b) => {
    const va = getter(a), vb = getter(b);
    if(va < vb) return retailSortState.dir === 1 ? -1 : 1;
    if(va > vb) return retailSortState.dir === 1 ? 1 : -1;
    return 0;
  });
  renderSegmentRows('retailTable', sorted);
}

function renderWinbackFor(saleType){
  const source = saleType === 'Wholesale' ? RAW.wholesale : RAW.retail;
  const customers = source.map(r => ({...r, __type:saleType}));

  const today = new Date();
  const winbacks = [];
  customers.forEach(cust => {
    const key = normPhone(cust['Phone']);
    const purchases = RAW.invoices
      .filter(r => normPhone(r['Phone']) === key)
      .map(r => parseInvoiceDate(r['Date']))
      .filter(Boolean)
      .sort((a,b) => b - a);
    if(purchases.length < 2) return;
    const mostRecent = purchases[0];
    const previous = purchases[1];
    const daysSince = Math.round((today - mostRecent) / (1000*60*60*24));
    const gapDays = Math.round((mostRecent - previous) / (1000*60*60*24));
    const priorStatus = classifyRetentionStatus(saleType, gapDays);
    if(priorStatus === 'Active') return; // wasn't actually at risk before this purchase
    if(daysSince >= 0 && daysSince <= 30){
      winbacks.push({ name: cust['Name'], type: cust.__type, daysSince, gapDays, priorStatus });
    }
  });

  winbacks.sort((a,b) => a.daysSince - b.daysSince);

  const body = document.getElementById(`winbackBody${saleType}`);
  if(!body) return;
  if(!winbacks.length){
    body.innerHTML = `<div class="alert-item">No recent win-backs in the last 30 days.</div>`;
    return;
  }
  body.innerHTML = winbacks.map(w => `
    <div class="alert-item">
      <b>${w.name}</b> &mdash; was away <b>${w.gapDays}d</b> (${w.priorStatus}), came back ${w.daysSince === 0 ? 'today' : w.daysSince + 'd ago'}
    </div>
  `).join('');
}

function renderWinback(){
  renderWinbackFor('Wholesale');
  renderWinbackFor('Retail');
}

function renderWinbackTrendFor(saleType, canvasId){
  const typeInvoices = RAW.invoices.filter(r => cleanSaleType(r['Sale Type']) === saleType);
  const purchaseDates = {};
  typeInvoices.forEach(r => {
    const n = normPhone(r['Phone']);
    const d = parseInvoiceDate(r['Date']);
    if(!n || !d) return;
    (purchaseDates[n] = purchaseDates[n] || []).push(d);
  });
  Object.values(purchaseDates).forEach(arr => arr.sort((a,b)=>a-b));

  const monthsPresent = MONTH_ORDER.filter(m => typeInvoices.some(r => r['Month'] === m));
  const winbackCounts = monthsPresent.map(() => 0);

  Object.values(purchaseDates).forEach(dates => {
    for(let i=1;i<dates.length;i++){
      const gapDays = Math.round((dates[i] - dates[i-1]) / (1000*60*60*24));
      if(gapDays >= 60){
        const m = monthKey(dates[i]);
        const idx = monthsPresent.indexOf(m);
        if(idx !== -1) winbackCounts[idx]++;
      }
    }
  });

  destroy(canvasId);
  charts[canvasId] = new Chart(document.getElementById(canvasId), {
    type:'bar',
    data:{ labels: monthsPresent, datasets:[{ label:'Win-Backs', data:winbackCounts, backgroundColor:'#2f8f5b' }] },
    options:{ responsive:true, plugins:{legend:{display:false}}, scales:{ y:{ ticks:{ precision:0 } } } }
  });
}

function renderWinbackTrend(){
  renderWinbackTrendFor('Wholesale', 'winbackTrendChartWholesale');
  renderWinbackTrendFor('Retail', 'winbackTrendChartRetail');
}

function renderSuddenDropFor(saleType){
  const body = document.getElementById('suddenDropBody' + saleType);
  if(!body) return;

  const today = new Date();
  const last7Start = new Date(today); last7Start.setDate(last7Start.getDate() - 7);
  const prev7Start = new Date(today); prev7Start.setDate(prev7Start.getDate() - 14);
  const prev7End = new Date(today); prev7End.setDate(prev7End.getDate() - 7);

  let last7Total = 0, prev7Total = 0;
  RAW.invoices.forEach(r => {
    if(cleanSaleType(r['Sale Type']) !== saleType) return;
    const d = parseInvoiceDate(r['Date']);
    if(!d) return;
    if(d > last7Start && d <= today) last7Total += num(r['Paid']);
    else if(d > prev7Start && d <= prev7End) prev7Total += num(r['Paid']);
  });

  if(prev7Total <= 0){
    body.innerHTML = '<div class="alert-item">Not enough prior-week data yet to compare.</div>';
    return;
  }
  const pctChange = ((last7Total - prev7Total) / prev7Total) * 100;
  if(pctChange <= -30){
    body.innerHTML = `<div class="alert-item"><b>&#9660; ${Math.abs(pctChange).toFixed(0)}% drop</b> &mdash; last 7 days: ${fmtINR(last7Total)} vs. previous 7 days: ${fmtINR(prev7Total)}.</div>`;
  } else {
    const arrow = pctChange >= 0 ? '&#9650;' : '&#9660;';
    body.innerHTML = `<div class="alert-item">No sudden drop. Last 7 days: ${fmtINR(last7Total)} vs. previous 7 days: ${fmtINR(prev7Total)} (${arrow} ${Math.abs(pctChange).toFixed(0)}%).</div>`;
  }
}

function renderSuddenDropAlert(){
  renderSuddenDropFor('Wholesale');
  renderSuddenDropFor('Retail');
}

function renderAboutToHighRisk(){
  const body = document.getElementById('aboutToHighRiskBody');
  if(!body) return;

  const warningWindow = 7; // days
  const wholesaleOnly = RAW.wholesale.map(r => ({...r, __type:'Wholesale'}));

  const candidates = wholesaleOnly
    .filter(r => classifyRetentionStatus('Wholesale', r['Gap']) === 'Attention')
    .map(r => {
      const threshold = RETENTION_THRESHOLDS.Wholesale.attention;
      return {...r, __daysUntil: threshold - num(r['Gap'])};
    })
    .filter(r => r.__daysUntil >= 0 && r.__daysUntil <= warningWindow)
    .sort((a,b) => a.__daysUntil - b.__daysUntil);

  if(!candidates.length){
    body.innerHTML = '<div class="alert-item">No one is close to crossing into High Risk right now.</div>';
    return;
  }
  body.innerHTML = candidates.map(r => `
    <div class="alert-item">
      <b>${r['Name']||'Unknown'}</b> &mdash; ${r['Gap']}d gap, crosses into High Risk in ${r.__daysUntil}d
      ${callButton(r['Phone'])}
      ${waButton(r['Phone'], r['Name'])}
    </div>
  `).join('');
}

function renderCallList(){
  // WHOLESALE: everyone who needs a call, no cap
  const wBody = document.getElementById('callListBodyWholesale');
  if(wBody){
    const needsCall = RAW.wholesale
      .filter(r => classifyRetentionStatus('Wholesale', r['Gap']) !== 'Active')
      .sort((a,b) => num(b['Gap']) - num(a['Gap']));
    if(!needsCall.length){
      wBody.innerHTML = '<div class="alert-item">No wholesale customers flagged right now &mdash; retention looks healthy.</div>';
    } else {
      const highRisk = needsCall.filter(r => classifyRetentionStatus('Wholesale', r['Gap']) === 'High Risk').length;
      const summary = `<div class="alert-item"><b>${needsCall.length} to call</b> &mdash; ${highRisk} High Risk, ${needsCall.length - highRisk} Attention</div>`;
      wBody.innerHTML = summary + needsCall.map(r => `
        <div class="alert-item">
          <b>${r['Gap']||'?'}d</b> &mdash; ${r['Name']||'Unknown'} &mdash; ${classifyRetentionStatus('Wholesale', r['Gap'])}
          ${callButton(r['Phone'])}
          ${waButton(r['Phone'], r['Name'])}
        </div>
      `).join('');
    }
  }

  // RETAIL: only the 5 biggest spenders who have gone quiet
  const rBody = document.getElementById('callListBodyRetail');
  if(rBody){
    const lapsed = RAW.retail
      .filter(r => classifyRetentionStatus('Retail', r['Gap']) !== 'Active')
      .sort((a,b) => num(b['Sale']) - num(a['Sale']))
      .slice(0, 5);
    if(!lapsed.length){
      rBody.innerHTML = '<div class="alert-item">No retail customers have gone quiet right now.</div>';
    } else {
      rBody.innerHTML = lapsed.map(r => `
        <div class="alert-item">
          <b>${r['Name']||'Unknown'}</b> &mdash; ${fmtINR(num(r['Sale']))} lifetime, ${r['Gap']||'?'}d since last purchase
          ${callButton(r['Phone'])}
          ${waButton(r['Phone'], r['Name'])}
        </div>
      `).join('');
    }
  }
}

const DOW_LABELS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
function renderDowChart(invoices){
  const byDow = [0,0,0,0,0,0,0];
  invoices.forEach(r => {
    const d = parseInvoiceDate(r['Date']);
    if(d) byDow[d.getDay()] += num(r['Paid']);
  });
  // Reorder Mon-Sun for display
  const order = [1,2,3,4,5,6,0];
  const labels = order.map(i => DOW_LABELS[i]);
  const data = order.map(i => byDow[i]);
  destroy('dowChart');
  charts.dowChart = new Chart(document.getElementById('dowChart'), {
    type:'bar',
    data:{ labels, datasets:[{ label:'Sales (₹)', data, backgroundColor:'#5b7290', barPercentage:0.6, categoryPercentage:0.8 }] },
    options:{ responsive:true, maintainAspectRatio:false, plugins:{legend:{display:false}}, scales:{ y:{ ticks:{ callback:v=>'₹'+v.toLocaleString('en-IN') } } } }
  });
}

function daysInMonthFromInvoices(invoices){
  // If exactly one month is in view, use its real day count (28-31); otherwise fall back to 31.
  const monthsPresent = [...new Set(invoices.map(r => r['Month']).filter(Boolean))];
  if(monthsPresent.length === 1){
    const { month: monthIdx, year } = monthParts(monthsPresent[0]);
    if(monthIdx >= 0){
      let totalDays = new Date(year, monthIdx+1, 0).getDate();
      // If this is the CURRENT ongoing month, don't count days that haven't happened yet
      const today = new Date();
      if(year === today.getFullYear() && monthIdx === today.getMonth()){
        totalDays = Math.min(totalDays, today.getDate());
      }
      return totalDays;
    }
  }
  return 31;
}

function renderDomChart(invoices){
  const byDay = Array(31).fill(0);
  invoices.forEach(r => {
    const d = parseInvoiceDate(r['Date']);
    if(d) byDay[d.getDate()-1] += num(r['Paid']);
  });
  const totalDays = daysInMonthFromInvoices(invoices);
  const zeroCount = byDay.slice(0, totalDays).filter(v => v === 0).length;
  const zeroEl = document.getElementById('zeroSalesDaysCount');
  if(zeroEl) zeroEl.textContent = `${zeroCount} of ${totalDays}`;
  const labels = Array.from({length:31}, (_,i)=>String(i+1));
  destroy('domChart');
  charts.domChart = new Chart(document.getElementById('domChart'), {
    type:'bar',
    data:{ labels, datasets:[{ label:'Sales (₹)', data:byDay, backgroundColor:'#5b7290', barPercentage:0.6, categoryPercentage:0.8 }] },
    options:{
      responsive:true, maintainAspectRatio:false,
      plugins:{legend:{display:false}},
      scales:{
        x:{ ticks:{ autoSkip:false, maxRotation:90, minRotation:45, font:{size:9} } },
        y:{ ticks:{ callback:v=>'₹'+v.toLocaleString('en-IN') } }
      },
      onClick:(evt, elements) => {
        if(!elements.length) return;
        const day = elements[0].index + 1;
        const invoicesForDay = invoices.filter(r => {
          const d = parseInvoiceDate(r['Date']);
          return d && d.getDate() === day;
        });
        showDrilldown(`Day ${day}`, invoicesForDay);
      }
    }
  });
}

function renderDomCustomerChart(invoices){
  const byDay = Array.from({length:31}, () => new Set());
  invoices.forEach(r => {
    const d = parseInvoiceDate(r['Date']);
    const n = normName(r['Customer']);
    if(d && n) byDay[d.getDate()-1].add(n);
  });
  const counts = byDay.map(s => s.size);
  const labels = Array.from({length:31}, (_,i)=>String(i+1));
  destroy('domCustChart');
  charts.domCustChart = new Chart(document.getElementById('domCustChart'), {
    type:'bar',
    data:{ labels, datasets:[{ label:'Customers', data:counts, backgroundColor:'#5b7290', barPercentage:0.6, categoryPercentage:0.8 }] },
    options:{
      responsive:true, maintainAspectRatio:false,
      plugins:{legend:{display:false}},
      scales:{
        x:{ ticks:{ autoSkip:false, maxRotation:90, minRotation:45, font:{size:9} } },
        y:{ ticks:{ precision:0 } }
      },
      onClick:(evt, elements) => {
        if(!elements.length) return;
        const day = elements[0].index + 1;
        const invoicesForDay = invoices.filter(r => {
          const d = parseInvoiceDate(r['Date']);
          return d && d.getDate() === day;
        });
        showDrilldown(`Day ${day} \u2014 Customers`, invoicesForDay);
      }
    }
  });
}

function renderVisitMixChart(){
  const monthsPresent = MONTH_ORDER.filter(m => invoicesByMonth.has(m));
  const wholesaleData = [];
  const retailData = [];
  monthsPresent.forEach(m => {
    const monthInvoices = invoicesOf(m);
    const wholesaleNames = new Set();
    const retailNames = new Set();
    monthInvoices.forEach(inv => {
      const type = cleanSaleType(inv['Sale Type']);
      const n = normPhone(inv['Phone']);
      if(!n) return;
      if(type === 'Wholesale') wholesaleNames.add(n);
      else if(type === 'Retail') retailNames.add(n);
    });
    wholesaleData.push(wholesaleNames.size);
    retailData.push(retailNames.size);
  });

  destroy('visitMixChart');
  charts.visitMixChart = new Chart(document.getElementById('visitMixChart'), {
    type:'bar',
    data:{
      labels: monthsPresent,
      datasets:[
        { label:'Wholesale', data:wholesaleData, backgroundColor:'#1f3a5f', stack:'visitmix' },
        { label:'Retail', data:retailData, backgroundColor:'#c1652f', stack:'visitmix' },
      ]
    },
    options:{
      responsive:true,
      plugins:{legend:{position:'bottom'}},
      scales:{
        x:{ stacked:true },
        y:{ stacked:true, ticks:{ precision:0 } }
      },
      onClick:(evt, elements) => {
        if(!elements.length) return;
        const idx = elements[0].index;
        const dsIndex = elements[0].datasetIndex;
        const label = monthsPresent[idx];
        const clickedType = dsIndex === 0 ? 'Wholesale' : 'Retail';
        const invoicesForMonth = RAW.invoices.filter(r => r['Month']===label && cleanSaleType(r['Sale Type'])===clickedType);
        showDrilldown(`${label} \u2014 ${clickedType}`, invoicesForMonth);
      }
    }
  });
}

let lastDrilldownInvoices = [];
let lastDrilldownMonth = '';
let drilldownSortState = { col:null, dir:0 };

function showDrilldown(monthLabel, invoicesForMonth){
  lastDrilldownInvoices = invoicesForMonth;
  lastDrilldownMonth = monthLabel;
  drilldownSortState = { col:null, dir:0 };
  updateSortIndicators('drilldownTable', null, 0);
  document.getElementById('drilldownTitle').textContent = `Invoices for ${monthLabel} (${invoicesForMonth.length})`;
  renderDrilldownRows(invoicesForMonth);
  document.getElementById('drilldownPanel').style.display = 'block';
}

function renderDrilldownRows(invoicesForMonth){
  const tbody = document.querySelector('#drilldownTable tbody');
  tbody.innerHTML = invoicesForMonth.slice(0,100).map((r, i) => `
    <tr>
      <td class="num-cell">${i+1}</td>
      <td>${r['Invoice']||'—'}</td>
      <td>${r['Customer']||'—'}</td>
      <td>${r['Date']||'—'}</td>
      <td>${cleanSaleType(r['Sale Type'])}</td>
      <td>${cleanPayment(r['Payment Mode'])}</td>
      <td class="num-cell">${fmtINR(num(r['Paid']))}</td>
    </tr>
  `).join('') + (invoicesForMonth.length > 100 ? `<tr><td colspan="7" class="empty-note">+ ${invoicesForMonth.length-100} more invoices this month</td></tr>` : '');
}
function closeDrilldown(){
  document.getElementById('drilldownPanel').style.display = 'none';
}

const INVOICE_SORT_GETTERS = {
  invoice: r => (r['Invoice']||'').toLowerCase(),
  customer: r => (r['Customer']||'').toLowerCase(),
  date: r => { const d = parseInvoiceDate(r['Date']); return d ? d.getTime() : 0; },
  saletype: r => cleanSaleType(r['Sale Type']),
  payment: r => cleanPayment(r['Payment Mode']),
  paid: r => num(r['Paid']),
};

function sortInvoiceTable(kind, col){
  const state = kind === 'search' ? invoiceSearchSortState : drilldownSortState;
  if(state.col === col){
    state.dir = (state.dir + 1) % 3;
  } else {
    state.col = col;
    state.dir = 1;
  }
  const tableId = kind === 'search' ? 'invoiceSearchTable' : 'drilldownTable';
  updateSortIndicators(tableId, col, state.dir);

  const source = kind === 'search' ? lastInvoiceSearchResults : lastDrilldownInvoices;
  const renderFn = kind === 'search' ? renderInvoiceSearchRows : renderDrilldownRows;

  if(state.dir === 0){
    renderFn(source);
    return;
  }
  const getter = INVOICE_SORT_GETTERS[col];
  const sorted = [...source].sort((a,b) => {
    const va = getter(a), vb = getter(b);
    if(va < vb) return state.dir === 1 ? -1 : 1;
    if(va > vb) return state.dir === 1 ? 1 : -1;
    return 0;
  });
  renderFn(sorted);
}

function normName(n){ return (n||'').toString().trim().toLowerCase(); }

function repeatCountsFor(saleType){
  const counts = {};
  RAW.invoices
    .filter(r => cleanSaleType(r['Sale Type']) === saleType)
    .forEach(r => {
      const n = normName(r['Customer']);
      if(!n) return;
      counts[n] = (counts[n]||0) + 1;
    });
  const names = Object.keys(counts);
  const repeat = names.filter(n => counts[n] > 1).length;
  const oneTime = names.length - repeat;
  return { repeat, oneTime, total: names.length };
}

function renderRepeatSplit(){
  const w = repeatCountsFor('Wholesale');
  const r = repeatCountsFor('Retail');

  document.getElementById('repeatPctWholesale').textContent = w.total ? Math.round((w.repeat/w.total)*100) + '%' : '\u2014';
  document.getElementById('repeatPctRetail').textContent = r.total ? Math.round((r.repeat/r.total)*100) + '%' : '\u2014';

  destroy('repeatChartWholesale');
  charts.repeatChartWholesale = new Chart(document.getElementById('repeatChartWholesale'), {
    type:'doughnut',
    data:{ labels:['Repeat', 'One-Time'], datasets:[{ data:[w.repeat, w.oneTime], backgroundColor:['#1f3a5f','#c1652f'] }] },
    options:{ responsive:true, plugins:{legend:{position:'bottom'}} }
  });

  destroy('repeatChartRetail');
  charts.repeatChartRetail = new Chart(document.getElementById('repeatChartRetail'), {
    type:'doughnut',
    data:{ labels:['Repeat', 'One-Time'], datasets:[{ data:[r.repeat, r.oneTime], backgroundColor:['#1f3a5f','#c1652f'] }] },
    options:{ responsive:true, plugins:{legend:{position:'bottom'}} }
  });
}

function resetCanvas(id){
  const old = document.getElementById(id);
  if(!old) return;
  const fresh = document.createElement('canvas');
  fresh.id = id;
  old.replaceWith(fresh);
}

let timingChartsFixed = false;
let retailSubTabFixed = false;
let retentionTabFixed = false;

function switchTab(tab){
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab===tab));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.toggle('active', c.dataset.tab===tab));

  const filterPanel = document.getElementById('globalFilterPanel');
  if(filterPanel){
    const showOn = ['overview', 'productmix', 'timing'];
    filterPanel.style.display = showOn.includes(tab) ? '' : 'none';
  }

  // Charts created while their tab was hidden (display:none) can get stuck at a
  // degenerate size -- sometimes even the canvas element's own width/height
  // attributes get stuck, which destroy()+recreate doesn't always clear.
  // The first time Timing becomes visible, swap in brand-new canvas elements
  // and rebuild from scratch to guarantee a clean slate.
  if(tab === 'timing' && !timingChartsFixed && (RAW.invoices.length || RAW.items.length)){
    timingChartsFixed = true;
    resetCanvas('dowChart');
    resetCanvas('domChart');
    resetCanvas('domCustChart');
    requestAnimationFrame(() => {
      renderDowChart(lastFilteredInvoices);
      renderDomChart(lastFilteredInvoices);
      renderDomCustomerChart(lastFilteredInvoices);
    });
  }

  if(tab === 'retention' && !retentionTabFixed && (RAW.invoices.length || RAW.items.length)){
    retentionTabFixed = true;
    ['repeatChartWholesale','churnChartWholesale2','cohortChartWholesale','winbackTrendChartWholesale'].forEach(resetCanvas);
    requestAnimationFrame(() => {
      renderRepeatSplit();
      renderChurnChartFor('Wholesale', 'churnChartWholesale2');
      renderCohortChartFor('Wholesale', 'cohortChartWholesale');
      renderWinbackTrendFor('Wholesale', 'winbackTrendChartWholesale');
    });
  }

  setTimeout(() => {
    Object.values(charts).forEach(c => { try{ c.resize(); }catch(e){} });
  }, 50);
}

function switchRetentionSubTab(type){
  document.querySelectorAll('#tab-retention .sub-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.subtab===type));
  document.querySelectorAll('#tab-retention .sub-tab-content').forEach(c => c.classList.toggle('active', c.dataset.subtab===type));

  // Same canvas-stuck-at-hidden-size issue as tab switching -- rebuild Retail's
  // charts fresh the first time that sub-tab is actually shown.
  if(type === 'retail' && !retailSubTabFixed && (RAW.invoices.length || RAW.items.length)){
    retailSubTabFixed = true;
    ['repeatChartRetail','churnChartRetail2','cohortChartRetail','winbackTrendChartRetail'].forEach(resetCanvas);
    requestAnimationFrame(() => {
      renderRepeatSplit();
      renderChurnChartFor('Retail', 'churnChartRetail2');
      renderCohortChartFor('Retail', 'cohortChartRetail');
      renderWinbackTrendFor('Retail', 'winbackTrendChartRetail');
    });
  }

  setTimeout(() => {
    Object.values(charts).forEach(c => { try{ c.resize(); }catch(e){} });
  }, 50);
}

function switchAlertsSubTab(type){
  document.querySelectorAll('#tab-alerts .sub-tab-btn').forEach(b => b.classList.toggle('active', b.dataset.subtab===type));
  document.querySelectorAll('#tab-alerts .sub-tab-content').forEach(c => c.classList.toggle('active', c.dataset.subtab===type));
  setTimeout(() => {
    Object.values(charts).forEach(c => { try{ c.resize(); }catch(e){} });
  }, 50);
}

function toggleFilterPanel(bodyId, chevronId){
  const body = document.getElementById(bodyId);
  const chevron = document.getElementById(chevronId);
  if(!body) return;
  body.classList.toggle('collapsed');
  if(chevron) chevron.classList.toggle('expanded');
}

function renderAvgGap(){
  const avg = (list) => {
    if(!list.length) return null;
    return list.reduce((s,r) => s + num(r['Gap']), 0) / list.length;
  };
  const wAvg = avg(RAW.wholesale);
  const rAvg = avg(RAW.retail);
  document.getElementById('gapWholesale').textContent = wAvg===null ? '\u2014' : Math.round(wAvg) + 'd';
  document.getElementById('gapRetail').textContent = rAvg===null ? '\u2014' : Math.round(rAvg) + 'd';
}

function initCompareTab(){
  const monthsPresent = MONTH_ORDER.filter(m => invoicesByMonth.has(m));
  const selA = document.getElementById('compareMonthA');
  const selB = document.getElementById('compareMonthB');
  if(!selA || !selB) return;
  const opts = monthsPresent.map(m => `<option value="${m}">${m}</option>`).join('');
  selA.innerHTML = opts;
  selB.innerHTML = opts;
  if(monthsPresent.length >= 2){
    selA.value = monthsPresent[monthsPresent.length-2];
    selB.value = monthsPresent[monthsPresent.length-1];
  } else if(monthsPresent.length === 1){
    selA.value = monthsPresent[0];
    selB.value = monthsPresent[0];
  }
  selA.onchange = renderComparison;
  selB.onchange = renderComparison;
  renderComparison();
}

function computeMonthMetrics(month){
  const invoices = invoicesOf(month);
  const items = itemsOf(month);
  const totalSales = invoices.reduce((s,r)=>s+num(r['Paid']),0);
  const totalProducts = items.reduce((s,r)=>s+num(r['Qty']),0);
  const uniqueCustomers = new Set(invoices.map(r=>normName(r['Customer'])).filter(Boolean)).size;
  const invoiceCount = new Set(invoices.map(r=>r['Invoice'])).size || invoices.length;
  const avgBill = invoiceCount ? totalSales/invoiceCount : 0;
  return { totalSales, totalProducts, uniqueCustomers, avgBill };
}

function pctChangeHTML(a, b){
  if(a === 0) return b === 0 ? '\u2014' : '<span class="trend-up">New</span>';
  const pct = ((b-a)/a)*100;
  if(Math.abs(pct) < 0.5) return '<span class="trend-flat">&#9679; flat</span>';
  const dir = pct > 0 ? 'up' : 'down';
  const arrow = pct > 0 ? '&#9650;' : '&#9660;';
  return `<span class="trend-${dir}">${arrow} ${Math.abs(pct).toFixed(0)}%</span>`;
}

function renderComparison(){
  const selA = document.getElementById('compareMonthA');
  const selB = document.getElementById('compareMonthB');
  if(!selA || !selB || !selA.value || !selB.value) return;
  const monthA = selA.value;
  const monthB = selB.value;
  document.getElementById('compareHeadA').textContent = monthA;
  document.getElementById('compareHeadB').textContent = monthB;

  const a = computeMonthMetrics(monthA);
  const b = computeMonthMetrics(monthB);

  const rows = [
    ['Total Sales', fmtINR(a.totalSales), fmtINR(b.totalSales), pctChangeHTML(a.totalSales, b.totalSales)],
    ['Total Products Sold', a.totalProducts.toLocaleString('en-IN'), b.totalProducts.toLocaleString('en-IN'), pctChangeHTML(a.totalProducts, b.totalProducts)],
    ['Unique Customers', a.uniqueCustomers.toLocaleString('en-IN'), b.uniqueCustomers.toLocaleString('en-IN'), pctChangeHTML(a.uniqueCustomers, b.uniqueCustomers)],
    ['Avg Bill Value', fmtINR(a.avgBill), fmtINR(b.avgBill), pctChangeHTML(a.avgBill, b.avgBill)],
  ];

  const tbody = document.querySelector('#compareTable tbody');
  tbody.innerHTML = rows.map((r, i) => `<tr><td class="num-cell">${i+1}</td><td>${r[0]}</td><td class="num-cell">${r[1]}</td><td class="num-cell">${r[2]}</td><td>${r[3]}</td></tr>`).join('');
}

function renderMixTrendChart(){
  const monthsPresent = MONTH_ORDER.filter(m => invoicesByMonth.has(m));
  const wholesaleData = [];
  const retailData = [];
  monthsPresent.forEach(m => {
    const monthInvoices = invoicesOf(m);
    let w = 0, r = 0;
    monthInvoices.forEach(inv => {
      const type = cleanSaleType(inv['Sale Type']);
      if(type === 'Wholesale') w += num(inv['Paid']);
      else if(type === 'Retail') r += num(inv['Paid']);
    });
    wholesaleData.push(w);
    retailData.push(r);
  });

  destroy('mixTrendChart');
  charts.mixTrendChart = new Chart(document.getElementById('mixTrendChart'), {
    type:'bar',
    data:{
      labels: monthsPresent,
      datasets:[
        { label:'Wholesale', data:wholesaleData, backgroundColor:'#1f3a5f', stack:'mix' },
        { label:'Retail', data:retailData, backgroundColor:'#c1652f', stack:'mix' },
      ]
    },
    options:{
      responsive:true,
      plugins:{legend:{position:'bottom'}},
      scales:{
        x:{ stacked:true },
        y:{ stacked:true, ticks:{ callback:v=>'\u20b9'+v.toLocaleString('en-IN') } }
      },
      onClick:(evt, elements) => {
        if(!elements.length) return;
        const idx = elements[0].index;
        const dsIndex = elements[0].datasetIndex;
        const label = monthsPresent[idx];
        const clickedType = dsIndex === 0 ? 'Wholesale' : 'Retail';
        const invoicesForMonth = RAW.invoices.filter(r => r['Month']===label && cleanSaleType(r['Sale Type'])===clickedType);
        showDrilldown(`${label} \u2014 ${clickedType}`, invoicesForMonth);
      }
    }
  });
}

let cohortPurchaseDataByType = { Wholesale:{}, Retail:{} };
let cohortContextByType = { Wholesale:{}, Retail:{} }; // { monthsPresent, firstMonth, monthsSeen }

function renderCohortChartFor(saleType, canvasId){
  const typeInvoices = RAW.invoices.filter(r => cleanSaleType(r['Sale Type']) === saleType);
  const firstMonth = {};
  const monthsSeen = {};
  const purchaseData = {};

  typeInvoices.forEach(r => {
    const n = normPhone(r['Phone']);
    if(!n) return;
    const m = r['Month'];
    if(!m) return;
    if(!monthsSeen[n]) monthsSeen[n] = new Set();
    monthsSeen[n].add(m);
    const idx = MONTH_ORDER.indexOf(m);
    if(firstMonth[n]===undefined || idx < MONTH_ORDER.indexOf(firstMonth[n])) firstMonth[n] = m;

    const d = parseInvoiceDate(r['Date']);
    if(!purchaseData[n]) purchaseData[n] = { dates:[], name:r['Customer'], phone:r['Phone'], type:saleType };
    if(d) purchaseData[n].dates.push(d);
  });
  Object.values(purchaseData).forEach(c => c.dates.sort((a,b)=>a-b));
  cohortPurchaseDataByType[saleType] = purchaseData;

  const monthsPresent = MONTH_ORDER.filter(m => Object.values(firstMonth).includes(m));
  cohortContextByType[saleType] = { monthsPresent, firstMonth, monthsSeen };

  const cohortSize = monthsPresent.map(m => Object.keys(firstMonth).filter(n => firstMonth[n]===m).length);
  const retained = monthsPresent.map(m => {
    const cohortNames = Object.keys(firstMonth).filter(n => firstMonth[n]===m);
    return cohortNames.filter(n => monthsSeen[n].size > 1).length;
  });

  destroy(canvasId);
  charts[canvasId] = new Chart(document.getElementById(canvasId), {
    type:'bar',
    data:{
      labels: monthsPresent,
      datasets:[
        { label:'Cohort Size', data:cohortSize, backgroundColor:'#c8d3de' },
        { label:'Bought Again Later', data:retained, backgroundColor:'#1f3a5f' },
      ]
    },
    options:{
      responsive:true, plugins:{legend:{position:'bottom'}}, scales:{ y:{ ticks:{ precision:0 } } },
      onClick:(evt, elements) => {
        if(!elements.length) return;
        const el = elements[0];
        if(el.datasetIndex !== 1) return; // only "Bought Again Later" is clickable
        const month = monthsPresent[el.index];
        const phones = Object.keys(firstMonth).filter(n => firstMonth[n]===month && monthsSeen[n].size > 1);
        showCohortDrilldown(month, phones, saleType);
      }
    }
  });
}

function renderCohortChart(){
  renderCohortChartFor('Wholesale', 'cohortChartWholesale');
  renderCohortChartFor('Retail', 'cohortChartRetail');
}

function showCohortDrilldown(month, phones, saleType){
  const purchaseData = cohortPurchaseDataByType[saleType] || {};
  const list = phones.map(p => {
    const c = purchaseData[p];
    if(!c) return null;
    return {
      name: c.name, phone: c.phone, type: c.type,
      firstPurchase: c.dates[0], lastPurchase: c.dates[c.dates.length-1],
      visits: c.dates.length,
    };
  }).filter(Boolean);
  lastCohortList = list;
  cohortSortState = { col:null, dir:0 };
  updateSortIndicators('cohortDrilldownTable', null, 0);
  document.getElementById('cohortDrilldownTitle').textContent = `${saleType} \u2014 bought again after first purchase in ${month} (${list.length})`;
  renderCohortDrilldownRows(list);
  document.getElementById('cohortDrilldownPanel').style.display = 'block';
}

function renderCohortDrilldownRows(list){
  const tbody = document.querySelector('#cohortDrilldownTable tbody');
  if(!list.length){
    tbody.innerHTML = '<tr><td colspan="7" class="empty-note">No customers to show.</td></tr>';
    return;
  }
  const fmtDate = d => d ? d.toLocaleDateString('en-IN', {day:'2-digit', month:'short', year:'numeric'}) : '\u2014';
  tbody.innerHTML = list.map((c, i) => `
    <tr>
      <td class="num-cell">${i+1}</td>
      <td>${c.name || '\u2014'}</td>
      <td class="num-cell">${c.phone || '\u2014'}${waButton(c.phone, c.name)}</td>
      <td>${c.type || '\u2014'}</td>
      <td>${fmtDate(c.firstPurchase)}</td>
      <td>${fmtDate(c.lastPurchase)}</td>
      <td class="num-cell">${c.visits}</td>
    </tr>
  `).join('');
}
function closeCohortDrilldown(){
  document.getElementById('cohortDrilldownPanel').style.display = 'none';
}

let lastCohortList = [];
let cohortSortState = { col:null, dir:0 };
const COHORT_SORT_GETTERS = {
  name: c => (c.name||'').toLowerCase(),
  phone: c => normPhone(c.phone),
  type: c => c.type || '',
  firstpurchase: c => c.firstPurchase ? c.firstPurchase.getTime() : 0,
  lastpurchase: c => c.lastPurchase ? c.lastPurchase.getTime() : 0,
  visits: c => c.visits || 0,
};
function sortCohortTable(col){
  if(cohortSortState.col === col){
    cohortSortState.dir = (cohortSortState.dir + 1) % 3;
  } else {
    cohortSortState.col = col;
    cohortSortState.dir = 1;
  }
  updateSortIndicators('cohortDrilldownTable', col, cohortSortState.dir);
  if(cohortSortState.dir === 0){
    renderCohortDrilldownRows(lastCohortList);
    return;
  }
  const getter = COHORT_SORT_GETTERS[col];
  const sorted = [...lastCohortList].sort((a,b) => {
    const va = getter(a), vb = getter(b);
    if(va < vb) return cohortSortState.dir === 1 ? -1 : 1;
    if(va > vb) return cohortSortState.dir === 1 ? 1 : -1;
    return 0;
  });
  renderCohortDrilldownRows(sorted);
}

function renderChurnChartFor(saleType, canvasId){
  const typeInvoices = RAW.invoices.filter(r => cleanSaleType(r['Sale Type']) === saleType);

  const purchaseDates = {};
  typeInvoices.forEach(r => {
    const n = normName(r['Customer']);
    const d = parseInvoiceDate(r['Date']);
    if(!n || !d) return;
    (purchaseDates[n] = purchaseDates[n] || []).push(d);
  });
  Object.values(purchaseDates).forEach(arr => arr.sort((a,b)=>a-b));

  const monthsPresent = MONTH_ORDER.filter(m => typeInvoices.some(r => r['Month'] === m));
  if(!monthsPresent.length){ destroy(canvasId); return; }


  const newCounts = [];
  const atRiskCounts = [];
  const allNames = Object.keys(purchaseDates);

  monthsPresent.forEach(m => {
    const { month: monthIdx, year } = monthParts(m);
    const monthEnd = new Date(year, monthIdx + 1, 0);

    let newCount = 0;
    let atRisk = 0;
    allNames.forEach(n => {
      const dates = purchaseDates[n];
      const first = dates[0];
      if(first.getFullYear() === year && first.getMonth() === monthIdx) newCount++;

      const upToMonth = dates.filter(d => d <= monthEnd);
      if(!upToMonth.length) return;
      const last = upToMonth[upToMonth.length - 1];
      const gapDays = Math.round((monthEnd - last) / (1000*60*60*24));
      if(classifyRetentionStatus(saleType, gapDays) === 'High Risk') atRisk++;
    });
    newCounts.push(newCount);
    atRiskCounts.push(atRisk);
  });

  const highRiskThreshold = RETENTION_THRESHOLDS[saleType] ? RETENTION_THRESHOLDS[saleType].attention : 90;
  destroy(canvasId);
  charts[canvasId] = new Chart(document.getElementById(canvasId), {
    type:'line',
    data:{
      labels: monthsPresent,
      datasets:[
        { label:'New Customers', data:newCounts, borderColor:'#2f8f5b', backgroundColor:'rgba(47,143,91,0.12)', tension:0.2, fill:true },
        { label:`At-Risk (${highRiskThreshold}+ days)`, data:atRiskCounts, borderColor:'#c1432f', backgroundColor:'rgba(193,67,47,0.08)', tension:0.2, fill:true },
      ]
    },
    options:{ responsive:true, plugins:{legend:{position:'bottom'}}, scales:{ y:{ ticks:{ precision:0 } } } }
  });
}

function renderChurnAcquisitionTrend(){
  renderChurnChartFor('Wholesale', 'churnChartWholesale2');
  renderChurnChartFor('Retail', 'churnChartRetail2');
}

function parseHour(timeStr){
  if(!timeStr) return null;
  const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})\s*([ap]m)?/i);
  if(!m) return null;
  let h = parseInt(m[1]);
  const ampm = (m[3]||'').toLowerCase();
  if(ampm === 'pm' && h !== 12) h += 12;
  if(ampm === 'am' && h === 12) h = 0;
  return h;
}

function renderHeatmap(invoices){
  const grid = {}; // grid[dow][hour] = total
  invoices.forEach(r => {
    const d = parseInvoiceDate(r['Date']);
    const h = parseHour(r['Time']);
    if(d===null || h===null) return;
    const dow = d.getDay();
    grid[dow] = grid[dow] || {};
    grid[dow][h] = (grid[dow][h]||0) + num(r['Paid']);
  });

  let maxVal = 0;
  Object.values(grid).forEach(row => Object.values(row).forEach(v => { if(v>maxVal) maxVal = v; }));

  const dowOrder = [1,2,3,4,5,6,0]; // Mon..Sun
  const hours = Array.from({length:24}, (_,i)=>i);

  let html = '<thead><tr><th class="row-label"></th>' + hours.map(h => `<th>${h}</th>`).join('') + '</tr></thead><tbody>';
  dowOrder.forEach(dow => {
    html += `<tr><td class="row-label">${DOW_LABELS[dow]}</td>`;
    hours.forEach(h => {
      const val = (grid[dow] && grid[dow][h]) || 0;
      const intensity = maxVal ? val / maxVal : 0;
      const alpha = 0.08 + intensity * 0.85;
      const bg = `rgba(31,58,95,${alpha.toFixed(2)})`;
      html += `<td><div class="cell" style="background:${bg}" title="${DOW_LABELS[dow]} ${h}:00 \u2014 ${fmtINR(val)}">${val ? '' : ''}</div></td>`;
    });
    html += '</tr>';
  });
  html += '</tbody>';
  document.getElementById('heatmapTable').innerHTML = html;
}

function renderBundles(items){
  const byInvoice = {};
  items.forEach(r => {
    const inv = r['Invoice #'] || r['Invoice'];
    if(!inv) return;
    byInvoice[inv] = byInvoice[inv] || new Set();
    byInvoice[inv].add(r['Type'] || 'Unknown');
  });

  const pairCounts = {};
  Object.values(byInvoice).forEach(typeSet => {
    const types = [...typeSet].sort();
    for(let i=0;i<types.length;i++){
      for(let j=i+1;j<types.length;j++){
        const key = `${types[i]} + ${types[j]}`;
        pairCounts[key] = (pairCounts[key]||0) + 1;
      }
    }
  });

  const sorted = Object.entries(pairCounts).sort((a,b)=>b[1]-a[1]).slice(0,6);
  const body = document.getElementById('bundleBody');
  if(!sorted.length){
    body.innerHTML = '<div class="alert-item">Not enough multi-item invoices to detect patterns yet.</div>';
    return;
  }
  body.innerHTML = sorted.map(([pair,count]) => `
    <div class="bundle-item"><span>${pair}</span><span class="bundle-count">${count} invoices</span></div>
  `).join('');
}

let lastInvoiceSearchResults = [];
let invoiceSearchSortState = { col:null, dir:0 };

function runInvoiceSearch(){
  const q = document.getElementById('invoiceSearchInput').value.trim().toLowerCase();
  const tbody = document.querySelector('#invoiceSearchTable tbody');
  invoiceSearchSortState = { col:null, dir:0 };
  updateSortIndicators('invoiceSearchTable', null, 0);
  if(!q){
    lastInvoiceSearchResults = [];
    tbody.innerHTML = '<tr><td colspan="7" class="empty-note">Type above to search across all invoices.</td></tr>';
    return;
  }
  const matches = RAW.invoices.filter(r =>
    (r['Invoice']||'').toLowerCase().includes(q) || (r['Customer']||'').toLowerCase().includes(q)
  ).slice(0,50);
  lastInvoiceSearchResults = matches;
  if(!matches.length){
    tbody.innerHTML = '<tr><td colspan="7" class="empty-note">No invoices match &ldquo;' + q + '&rdquo;.</td></tr>';
    return;
  }
  renderInvoiceSearchRows(matches);
}

function renderInvoiceSearchRows(matches){
  const tbody = document.querySelector('#invoiceSearchTable tbody');
  if(!matches.length){
    tbody.innerHTML = '<tr><td colspan="7" class="empty-note">No invoices match the current search.</td></tr>';
    return;
  }
  tbody.innerHTML = matches.map((r, i) => `
    <tr>
      <td class="num-cell">${i+1}</td>
      <td>${r['Invoice']||'\u2014'}</td>
      <td>${r['Customer']||'\u2014'}</td>
      <td>${r['Date']||'\u2014'}</td>
      <td>${cleanSaleType(r['Sale Type'])}</td>
      <td>${cleanPayment(r['Payment Mode'])}</td>
      <td class="num-cell">${fmtINR(num(r['Paid']))}</td>
    </tr>
  `).join('');
}

function showTimeline(name){
  const n = normName(name);
  const matches = RAW.invoices
    .filter(r => normName(r['Customer']) === n)
    .filter(r => parseInvoiceDate(r['Date']))
    .sort((a,b) => parseInvoiceDate(a['Date']) - parseInvoiceDate(b['Date']));

  document.getElementById('timelineTitle').textContent = `Purchase history for ${name}`;
  document.getElementById('timelinePanel').style.display = 'block';
  const emptyEl = document.getElementById('timelineEmpty');
  const canvasEl = document.getElementById('timelineChart');
  const crossSellEl = document.getElementById('crossSellBody');

  if(!matches.length){
    emptyEl.style.display = 'block';
    canvasEl.style.display = 'none';
    if(crossSellEl) crossSellEl.innerHTML = '';
    return;
  }
  emptyEl.style.display = 'none';
  canvasEl.style.display = 'block';

  destroy('timelineChart');
  charts.timelineChart = new Chart(canvasEl, {
    type:'line',
    data:{
      labels: matches.map(r => r['Date']),
      datasets:[{ label:'Paid (\u20b9)', data: matches.map(r => num(r['Paid'])), borderColor:'#1f3a5f', backgroundColor:'rgba(31,58,95,0.1)', tension:0.2, fill:true, pointRadius:3 }]
    },
    options:{ responsive:true, plugins:{legend:{display:false}}, scales:{ y:{ ticks:{ callback:v=>'\u20b9'+v.toLocaleString('en-IN') } } } }
  });

  if(crossSellEl) renderCrossSell(matches, crossSellEl);
}

function renderCrossSell(customerInvoices, el){
  const invoiceNumbers = new Set(customerInvoices.map(r => r['Invoice']).filter(Boolean));
  const custItemTypes = new Set();
  RAW.items.forEach(r => {
    const inv = r['Invoice #'] || r['Invoice'];
    if(invoiceNumbers.has(inv)) custItemTypes.add(r['Type'] || 'Unknown');
  });

  if(!custItemTypes.size){
    el.innerHTML = '';
    return;
  }

  // Global co-occurrence: for each item type this customer already owns,
  // find what else tends to be bought alongside it that they DON'T have yet.
  const byInvoice = {};
  RAW.items.forEach(r => {
    const inv = r['Invoice #'] || r['Invoice'];
    if(!inv) return;
    byInvoice[inv] = byInvoice[inv] || new Set();
    byInvoice[inv].add(r['Type'] || 'Unknown');
  });

  const suggestionCounts = {};
  Object.values(byInvoice).forEach(typeSet => {
    const types = [...typeSet];
    types.forEach(a => {
      if(!custItemTypes.has(a)) return;
      types.forEach(b => {
        if(a === b || custItemTypes.has(b)) return;
        suggestionCounts[b] = (suggestionCounts[b]||0) + 1;
      });
    });
  });

  const sorted = Object.entries(suggestionCounts).sort((a,b)=>b[1]-a[1]).slice(0,3);
  if(!sorted.length){
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `<div class="cross-sell-box">&#128161; Based on what they've bought (${[...custItemTypes].join(', ')}), often paired with: <b>${sorted.map(s=>s[0]).join(', ')}</b></div>`;
}

function closeTimeline(){
  document.getElementById('timelinePanel').style.display = 'none';
}

function toggleTheme(){
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const next = isDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);

  Chart.defaults.color = next === 'dark' ? '#9aa4b2' : '#67707d';
  Chart.defaults.borderColor = next === 'dark' ? '#2a323d' : '#e4e7ec';

  const btn = document.getElementById('themeToggleBtn');
  if(btn) btn.innerHTML = next === 'dark' ? '&#9728;&#65039; Light' : '&#127769; Dark';

  // Recreate charts so they pick up the new default colors
  if(RAW.invoices.length || RAW.items.length){
    applyFilters();
    renderTrends();
    renderAvgGap();
    renderRepeatSplit();
    renderCohortChart();
    renderChurnAcquisitionTrend();
  }
}

loadAll();
