import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { 
    getFirestore, collection, getDocs as firestoreGetDocs, getDoc as firestoreGetDoc, doc, setDoc, deleteDoc, query, where, writeBatch 
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore-lite.js";

// ==========================================
// 你的 Firebase 專案設定
// ==========================================
const firebaseConfig = {
  apiKey: "AIzaSyCJG8IR8ibUWF1m8-4C9VInA2FXXWSQSJ8",
  authDomain: "bookkeeping-80cd1.firebaseapp.com",
  projectId: "bookkeeping-80cd1",
  storageBucket: "bookkeeping-80cd1.firebasestorage.app",
  messagingSenderId: "445068237032",
  appId: "1:445068237032:web:21c27ffbebb283efa2115d",
  measurementId: "G-DT8LFSFRXF"
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

const SYNC_META_DOC_ID = 'system_sync_meta';
const SYNC_META_TYPE = 'system_meta';
const NON_EXPENSE_MAIN = '*非支出*';
const STOCK_LEDGER = '股票帳本';
const LOAN_LEDGER='貸款帳本';
const ledgerDisplayName=name=>name===STOCK_LEDGER?'存款帳本':name;
const LOAN_CATEGORIES=['房貸','車貸','信貸','其他貸款'];
function inferLoanCategory(name){const n=String(name||'');return /房貸|房屋貸款|房屋抵押|住宅貸款|購屋貸款/.test(n)?'房貸':/車貸|汽車貸款|機車貸款|汽車分期|機車分期/.test(n)?'車貸':/信貸|信用貸款|個人信貸/.test(n)?'信貸':'其他貸款';}
const BUILTIN_LEDGERS = ['日常帳本', STOCK_LEDGER, LOAN_LEDGER];
const STOCK_CATEGORY_DEFS = [
    ['股票交易','📈',['股票買進','股票賣出','期初持股','歷史股票支出','歷史股票收入']],
    ['股票收益','💰',['現金股利','其他投資收入']],
    ['交易費用','🧾',['券商手續費','證券交易稅','其他交易費用']]
];
const currentLedgerName = () => document.getElementById('globalLedgerSelect')?.value || '日常帳本';
const isStockLedger = () => currentLedgerName() === STOCK_LEDGER;
const isFinanceLedger = () => [STOCK_LEDGER,LOAN_LEDGER].includes(currentLedgerName());
let pendingLedgerWrites = 0;
function availableLedgers() {
    const result = rawManageList.filter(d=>d.type==='帳本');
    for (const name of BUILTIN_LEDGERS) if (!result.some(d=>d.name===name)) {
        result.push({id:'builtin_ledger_'+name,type:'帳本',name,builtin:true});
    }
    return result;
}
function isProtectedLedger(type,id) {
    return type==='帳本' && availableLedgers().some(d=>String(d.id)===String(id)&&BUILTIN_LEDGERS.includes(d.name));
}
function isBuiltinStockCategory(id) {return String(id).startsWith('builtin_stock_');}


// 全域變數
let rawManageList = [];
let rawExpensesList = [];
let appData = { '帳本': [], '使用者': [], '大分類': [], '小分類': [], '專案': [] };
let validExpenseData = []; 
let exceptionExpenseData = []; 

let currentChartInOut = '支出'; 
let currentChartTime = '本月';
let currentCalDate = new Date();
let selectedDateStr = formatDate(new Date());
let currentChartDetailLabel = '';

let compareMode = 'currentYearMonth'; 
let compareSelectedPeriods = [];
const compareColors = ['#F44336', '#2196F3', '#4CAF50', '#FF9800', '#9C27B0'];

let isGroupedView = false;
let currentAdjustUser = '';
let currentSysBalances = { cash: 0, bank: 0, credit: 0 };

// 省額度自動同步控制變數
let isSyncing = false;
let lastAutoCheckTime = 0;
let lastKnownMetaTime = 0;
// V16: keep existing cache keys, no version-triggered full reads.
const SYNC_CHECK_INTERVAL = 5 * 60 * 1000;
const LAST_CHECK_KEY = 'bk_v16_last_successful_check';
const QUOTA_DAY_KEY = 'bk_v16_read_quota_day';
let financeReadCache = null;
function pacificDay(){return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
function quotaBlocked(){return localStorage.getItem(QUOTA_DAY_KEY)===pacificDay();}
function isQuotaError(e){return String(e?.code||'').includes('resource-exhausted')||/quota exceeded/i.test(String(e?.message||''));}
async function guardedRead(fn,ref){
    if(quotaBlocked())throw Object.assign(new Error('今日讀取額度已達上限；已暫停讀取，保留本機資料。'),{code:'resource-exhausted'});
    try{return await fn(ref);}catch(e){if(isQuotaError(e)){safeLocalSet(QUOTA_DAY_KEY,pacificDay());setSyncStatus('讀取額度已滿 · 保留本機資料',true);}throw e;}
}
const getDoc=ref=>guardedRead(firestoreGetDoc,ref);
const getDocs=ref=>guardedRead(firestoreGetDocs,ref);
async function readSyncMeta(){const snap=await getDoc(doc(db,'manageData',SYNC_META_DOC_ID));const m=snap.exists()?snap.data():{};lastKnownMetaTime=Math.max(lastKnownMetaTime,Number(m.manageUpdatedAt||0),Number(m.expenseUpdatedAt||0));return m;}
function saveSyncedArray(dataKey,syncKey,rows,ts){if(safeLocalSet(dataKey,rows)){safeLocalSet(syncKey,String(ts||1));}else{localStorage.removeItem(syncKey);}}
function cachedLedger(ledger){const k=getCacheKeys(ledger),rows=safeLocalGetJson(k.expData,null);return {k,rows:Array.isArray(rows)?rows.filter(e=>e&&e.ledgerName===ledger&&!e.isDeleted):null,ts:Array.isArray(rows)?Number(localStorage.getItem(k.expSync)||0)||0:0};}
function applyExpenseDelta(rows,items,ledger){const map=new Map(rows.map(x=>[String(x.id),x]));for(const d of items){const id=String(d.id),old=map.get(id);if(old&&Number(old.updatedAt||0)>Number(d.updatedAt||0))continue;if(d.isDeleted===true||d.ledgerName!==ledger)map.delete(id);else map.set(id,d);}return [...map.values()];}


// ==========================================
// 本機快取與增量同步工具（自動執行，免手動按鈕）
// ==========================================
function getCacheKeys(ledger) {
    return {
        manageData: 'bk_v2_manage_data',
        manageSync: 'bk_v2_manage_sync',
        expData: `bk_v2_exp_data_${ledger}`,
        expSync: `bk_v2_exp_sync_${ledger}`,
        lastLedger: 'bk_v2_last_ledger'
    };
}

function safeLocalSet(key, val) {
    try {
        localStorage.setItem(key, typeof val === 'string' ? val : JSON.stringify(val));
        return true;
    } catch (e) {
        console.warn('本機快取儲存空間不足，略過快取寫入：', e);
        return false;
    }
}

function safeLocalGetJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
        return fallback;
    }
}

function getSyncTimestamp() {
    const now = Math.max(Date.now(), lastKnownMetaTime + 1);
    lastKnownMetaTime = now;
    return now;
}

async function updateSyncMeta(kind, ts) {
    const payload = { type: SYNC_META_TYPE, id: SYNC_META_DOC_ID };
    if (kind === 'expense' || kind === 'both') payload.expenseUpdatedAt = ts;
    if (kind === 'manage' || kind === 'both') payload.manageUpdatedAt = ts;
    try {
        await setDoc(doc(db, "manageData", SYNC_META_DOC_ID), payload, { merge: true });
    } catch (e) {
        console.warn('同步標記更新失敗：', e);
    }
}

function saveCurrentCache(ledger) {
    const keys = getCacheKeys(ledger);
    if(!safeLocalSet(keys.manageData, rawManageList))localStorage.removeItem(keys.manageSync);
    if(!safeLocalSet(keys.expData, rawExpensesList))localStorage.removeItem(keys.expSync);
}

// ==========================================
// 一次性自動遷移：刪除舊「結帳」大項目並將舊資料移轉至「*非支出*」
// ==========================================
function needsLegacyNonExpenseMigration(e) {
    if (!e || e.isDeleted === true) return false;
    if (e.mainCategory === '結帳') return false;
    if (e.mainCategory === '轉帳' && e.subCategory === '轉帳') return true;
    if (e.mainCategory === '信用卡' && e.subCategory === '繳信用卡') return true;
    if (e.mainCategory === '現金存入' && e.subCategory === '現金存入') return true;
    if (e.mainCategory === '現金轉出' && e.subCategory === '現金轉出') return true;
    return false;
}

async function migrateLegacyNonExpenseData(ledger) {
    const manageToDelete = [];
    const manageToMove = rawManageList.filter(d =>
        d.type === '小分類' && d.parentName === '結帳' && d.name !== '結帳'
    );
    const expensesToMove = rawExpensesList.filter(needsLegacyNonExpenseMigration);

    if (manageToDelete.length === 0 && manageToMove.length === 0 && expensesToMove.length === 0) {
        return false;
    }

    const nowTs = getSyncTimestamp();
    const ops = [];

    const deleteManageIds = new Set();
    manageToDelete.forEach(m => {
        deleteManageIds.add(String(m.id));
        ops.push({ op: 'delete', col: 'manageData', id: String(m.id) });
    });

    const movedManageMap = new Map();
    manageToMove.forEach(m => {
        const updated = { ...m, parentName: NON_EXPENSE_MAIN };
        movedManageMap.set(String(m.id), updated);
        ops.push({ op: 'set', col: 'manageData', id: String(m.id), data: updated });
    });

    const movedExpMap = new Map();
    expensesToMove.forEach(e => {
        const newSub = (e.mainCategory === '結帳' && !e.subCategory) ? '結帳' : e.subCategory;
        const updated = {
            ...e,
            mainCategory: NON_EXPENSE_MAIN,
            subCategory: newSub,
            updatedAt: nowTs
        };
        movedExpMap.set(String(e.id), updated);
        ops.push({ op: 'set', col: 'expenses', id: String(e.id), data: updated });
    });

    try {
        // 每批最多 400 筆寫入，避免超過 Firestore 單批 500 筆限制
        const CHUNK_SIZE = 400;
        for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
            const batch = writeBatch(db);
            const chunk = ops.slice(i, i + CHUNK_SIZE);
            chunk.forEach(item => {
                const ref = doc(db, item.col, item.id);
                if (item.op === 'delete') batch.delete(ref);
                else batch.set(ref, item.data);
            });
            await batch.commit();
        }

        const manageChanged = manageToDelete.length > 0 || manageToMove.length > 0;
        const expChanged = expensesToMove.length > 0;
        const keys = getCacheKeys(ledger);

        if (manageChanged) {
            rawManageList = rawManageList
                .filter(d => !deleteManageIds.has(String(d.id)))
                .map(d => movedManageMap.get(String(d.id)) || d);
            safeLocalSet(keys.manageSync, String(nowTs));
        }

        if (expChanged) {
            rawExpensesList = rawExpensesList.map(e => movedExpMap.get(String(e.id)) || e);
            safeLocalSet(keys.expSync, String(nowTs));
        }

        if (manageChanged && expChanged) await updateSyncMeta('both', nowTs);
        else if (manageChanged) await updateSyncMeta('manage', nowTs);
        else if (expChanged) await updateSyncMeta('expense', nowTs);

        saveCurrentCache(ledger);
        return true;
    } catch (err) {
        console.error('舊資料自動遷移失敗：', err);
        return false;
    }
}

// ==========================================
// CSV 匯出 / 匯入邏輯
// ==========================================
const UNIFIED_CSV_HEADERS = ["id", "date", "type", "amount", "payMethod", "user", "targetUser", "mainCategory", "subCategory", "project", "content", "ledgerName", "isRepaid", "legacyFinanceAction", "legacyTarget", "legacyMain", "legacySub", "financeId", "financeAction", "stockCode", "stockName", "quantity", "unitPrice", "fee", "tax", "debtName", "debtKind", "createdAt", "financeMemo", "creditLimit", "dailyTarget", "dailyMain", "dailySub", "dailyProject", "dailyRepaid", "loanCategory", "reviewPending", "correctionTarget", "includeInDaily", "dailyLinkSnapshot", "debtLinkSnapshot"];
const FAMILY_OPENING_ROWS = [{"id":"fin_open_20261211_wife_0050","date":"2026-12-11","type":"支出","amount":"41538","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"股票交易","subCategory":"期初持股","project":"","content":"券商庫存快照；市價 86.15 元；歷史配息 358 元；券商損益 10028 元（僅供參考，不計入日常收支）","ledgerName":"股票帳本","isRepaid":"true","legacyFinanceAction":"","legacyTarget":"","legacyMain":"","legacySub":"","financeId":"fin_open_20261211_wife_0050","financeAction":"stockOpen","stockCode":"0050","stockName":"元大台灣50","quantity":"600","unitPrice":"69.230000","fee":"0","tax":"0","createdAt":"0","financeMemo":"券商庫存快照；市價 86.15 元；歷史配息 358 元；券商損益 10028 元（僅供參考，不計入日常收支）"},{"id":"fin_open_20261211_wife_00878","date":"2026-12-11","type":"支出","amount":"12370","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"股票交易","subCategory":"期初持股","project":"","content":"券商庫存快照；市價 27.50 元；歷史配息 500 元；券商損益 -1401 元（僅供參考，不計入日常收支）","ledgerName":"股票帳本","isRepaid":"true","legacyFinanceAction":"","legacyTarget":"","legacyMain":"","legacySub":"","financeId":"fin_open_20261211_wife_00878","financeAction":"stockOpen","stockCode":"00878","stockName":"國泰永續高股息","quantity":"400","unitPrice":"30.925000","fee":"0","tax":"0","createdAt":"0","financeMemo":"券商庫存快照；市價 27.50 元；歷史配息 500 元；券商損益 -1401 元（僅供參考，不計入日常收支）"},{"id":"fin_open_20261211_wife_2330","date":"2026-12-11","type":"支出","amount":"132041","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"股票交易","subCategory":"期初持股","project":"","content":"券商庫存快照；市價 2010 元；歷史配息 1516 元；券商損益 28048 元（僅供參考，不計入日常收支）","ledgerName":"股票帳本","isRepaid":"true","legacyFinanceAction":"","legacyTarget":"","legacyMain":"","legacySub":"","financeId":"fin_open_20261211_wife_2330","financeAction":"stockOpen","stockCode":"2330","stockName":"台積電","quantity":"80","unitPrice":"1650.512500","fee":"0","tax":"0","createdAt":"0","financeMemo":"券商庫存快照；市價 2010 元；歷史配息 1516 元；券商損益 28048 元（僅供參考，不計入日常收支）"},{"id":"fin_open_20261211_wife_2887","date":"2026-12-11","type":"支出","amount":"14512","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"股票交易","subCategory":"期初持股","project":"","content":"券商庫存快照；市價 30.85 元；歷史配息 0 元；券商損益 -2229 元（僅供參考，不計入日常收支）","ledgerName":"股票帳本","isRepaid":"true","legacyFinanceAction":"","legacyTarget":"","legacyMain":"","legacySub":"","financeId":"fin_open_20261211_wife_2887","financeAction":"stockOpen","stockCode":"2887","stockName":"台新新光金","quantity":"400","unitPrice":"36.280000","fee":"0","tax":"0","createdAt":"0","financeMemo":"券商庫存快照；市價 30.85 元；歷史配息 0 元；券商損益 -2229 元（僅供參考，不計入日常收支）"},{"id":"fin_open_20261211_wife_3189","date":"2026-12-11","type":"支出","amount":"35866","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"股票交易","subCategory":"期初持股","project":"","content":"券商庫存快照；老婆所有：兩帳戶分別 27 股／20,599 元、29 股／15,267 元；市價 427.50 元；歷史配息 9 元；券商損益 -12,038 元（僅供參考，不計入日常收支）","ledgerName":"股票帳本","isRepaid":"true","legacyFinanceAction":"","legacyTarget":"","legacyMain":"","legacySub":"","financeId":"fin_open_20261211_wife_3189","financeAction":"stockOpen","stockCode":"3189","stockName":"景碩","quantity":"56","unitPrice":"640.464286","fee":"0","tax":"0","createdAt":"0","financeMemo":"券商庫存快照；老婆所有：兩帳戶分別 27 股／20,599 元、29 股／15,267 元；市價 427.50 元；歷史配息 9 元；券商損益 -12,038 元（僅供參考，不計入日常收支）"},{"id":"fin_open_20261211_husband_0050","date":"2026-12-11","type":"支出","amount":"69540","payMethod":"銀行","user":"老公","targetUser":"老公","mainCategory":"股票交易","subCategory":"期初持股","project":"","content":"券商庫存快照；市價 86.15 元；歷史配息 0 元；券商損益 -12,903 元（僅供參考，不計入日常收支）","ledgerName":"股票帳本","isRepaid":"true","legacyFinanceAction":"","legacyTarget":"","legacyMain":"","legacySub":"","financeId":"fin_open_20261211_husband_0050","financeAction":"stockOpen","stockCode":"0050","stockName":"元大台灣50","quantity":"659","unitPrice":"105.523520","fee":"0","tax":"0","createdAt":"0","financeMemo":"券商庫存快照；市價 86.15 元；歷史配息 0 元；券商損益 -12,903 元（僅供參考，不計入日常收支）"},{"id":"fin_open_20261211_wife_cathay_credit","date":"2026-12-11","type":"收入","amount":"26394","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"信用卡債務","subCategory":"期初信用卡","project":"","content":"2026-12-11 信用卡剩餘欠款快照；不重複扣除日常餘額，歷史還款不再扣減此期初欠款。","ledgerName":"貸款帳本","isRepaid":"true","financeId":"fin_open_20261211_wife_cathay_credit","financeAction":"debtOpen","debtName":"國泰信用卡","debtKind":"信用卡","createdAt":"0","financeMemo":"2026-12-11 信用卡剩餘欠款快照；不重複扣除日常餘額，歷史還款不再扣減此期初欠款。","creditLimit":"30000"},{"id":"fin_open_20261211_wife_ctbc_credit","date":"2026-12-11","type":"收入","amount":"15853","payMethod":"銀行","user":"老婆","targetUser":"老婆","mainCategory":"信用卡債務","subCategory":"期初信用卡","project":"","content":"2026-12-11 期初已使用額度：20,000 − 4,147 = 15,853；不重複扣除日常餘額。","ledgerName":"貸款帳本","isRepaid":"true","financeId":"fin_open_20261211_wife_ctbc_credit","financeAction":"debtOpen","debtName":"中信信用卡","debtKind":"信用卡","createdAt":"0","financeMemo":"2026-12-11 期初已使用額度：20,000 − 4,147 = 15,853；不重複扣除日常餘額。","creditLimit":"20000"}];
const UNIFIED_LEDGERS=['日常帳本','股票帳本','貸款帳本'];
function unifiedCsvRow(r){
    if(LEGACY_FIN_ACTIONS.includes(r.action))return {...legacyDailyExpense(r),createdAt:r.createdAt||0,financeMemo:r.memo||''};
    return {...financeViewExpense(r,true),includeInDaily:r.includeInDaily??'',dailyLinkSnapshot:r.dailyLinkSnapshot?JSON.stringify(r.dailyLinkSnapshot):'',debtLinkSnapshot:r.debtLinkSnapshot?JSON.stringify(r.debtLinkSnapshot):'',user:r.payer||r.owner,targetUser:r.owner,content:r.memo||'',financeMemo:r.memo||'',createdAt:r.createdAt||0,creditLimit:r.creditLimit??'',loanCategory:r.loanCategory||'',dailyTarget:r.dailyTarget||'',dailyMain:r.dailyMain||'',dailySub:r.dailySub||'',dailyProject:r.dailyProject||'',dailyRepaid:r.dailyRepaid??'',reviewPending:r.reviewPending??'',correctionTarget:r.correctionTarget??''};
}
window.exportDataToCSV = async function(){
    if(isSyncing||pendingLedgerWrites)return;
    const btn=document.getElementById('exportBtn'),imp=document.getElementById('importBtn'),sel=document.getElementById('globalLedgerSelect');
    pendingLedgerWrites++;btn.disabled=true;imp.disabled=true;sel.disabled=true;
    try{
        const [snap,links]=await Promise.all([getDocs(collection(db,'expenses')),latestFinanceRecords()]);
        const ids=new Set(links.map(r=>String(r.id)));
        const rows=snap.docs.map(d=>({...d.data(),id:d.id})).filter(e=>e.isDeleted!==true&&UNIFIED_LEDGERS.includes(e.ledgerName)&&!ids.has(e.id)&&!e.financeId);
        rows.push(...links.map(unifiedCsvRow));
        if(!rows.length)return alert('三個帳本目前沒有可匯出的明細。');
        rows.sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.id).localeCompare(String(b.id)));
        const escape=v=>{const t=String(v??'');return /[,"\r\n]/.test(t)?'"'+t.replace(/"/g,'""')+'"':t;};
        const csv='\uFEFF'+[UNIFIED_CSV_HEADERS.join(','),...rows.map(r=>UNIFIED_CSV_HEADERS.map(k=>escape(r[k])).join(','))].join('\r\n');
        const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8;'}));
        const a=document.createElement('a');a.href=url;a.download='家庭三帳本_'+formatDate(new Date())+'.csv';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(err){alert('三帳本匯出失敗：'+err.message);}finally{pendingLedgerWrites--;btn.disabled=false;imp.disabled=false;sel.disabled=false;}
};

function parseCSV(text) {
    let result = [];
    let row = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        let char = text[i];
        let nextChar = text[i+1];
        
        if (inQuotes) {
            if (char === '"' && nextChar === '"') {
                cur += '"';
                i++;
            } else if (char === '"') {
                inQuotes = false;
            } else {
                cur += char;
            }
        } else {
            if (char === '"') {
                inQuotes = true;
            } else if (char === ',') {
                row.push(cur);
                cur = '';
            } else if (char === '\n' || (char === '\r' && nextChar === '\n')) {
                if (char === '\r') i++;
                row.push(cur);
                result.push(row);
                row = [];
                cur = '';
            } else {
                cur += char;
            }
        }
    }
    if (cur || text[text.length-1] === ',' || text[text.length-1] === '"') {
        row.push(cur);
    }
    if (row.length > 0) result.push(row);
    return result;
}

// 一個 CSV 只存一份金融主交易；日常現金流由主交易產生。
function unifiedFinanceRecord(item,prior,ts){
    if(item.legacyFinanceAction||LEGACY_FIN_ACTIONS.includes(item.financeAction))return legacyFinanceRecord({...item,legacyFinanceAction:item.legacyFinanceAction||item.financeAction},ts);
    const action=item.financeAction,stock=STOCK_ACTIONS.includes(action),cash=CASH_ACTIONS.includes(action),owner=item.targetUser||item.user;
    if(action==='saveAdjust'){const r={id:item.id,type:FINANCE_TYPE,ledgerName:STOCK_LEDGER,action,owner,payer:item.user||owner,method:item.payMethod,date:item.date,amount:Number(item.amount),memo:item.financeMemo||item.content||'存款校正',createdAt:Number(item.createdAt||prior?.createdAt||0),updatedAt:ts,isDeleted:false,reviewPending:item.reviewPending===true||item.reviewPending==='true',correctionTarget:item.correctionTarget===''||item.correctionTarget==null?null:Number(item.correctionTarget)};if(item.ledgerName!==STOCK_LEDGER)throw Error('存款校正帳本不符');validateSavingsCorrection(r);return r;}
    if(FUND_ACTIONS.includes(action)){const r={id:item.id,type:FINANCE_TYPE,ledgerName:fundLedger(action),action,owner,payer:item.user||owner,method:item.payMethod,date:item.date,amount:Number(item.amount),memo:item.financeMemo||item.content||'',createdAt:Number(item.createdAt||prior?.createdAt||0),updatedAt:ts,isDeleted:false,dailyTarget:item.dailyTarget||owner,dailyProject:item.dailyProject||'',dailyRepaid:item.dailyRepaid==='true'||item.dailyRepaid===true};validateFund(r);if(item.ledgerName!==r.ledgerName&&item.ledgerName!=='日常帳本')throw Error('資金帳本不符');return r;}
    if(!stock&&!['debtOpen','debtAdd','repay','cardSpend','debtAdjust'].includes(action))throw Error('不支援的連動類型：'+action);
    const ledger=stock?STOCK_LEDGER:LOAN_LEDGER;
    const amount=Number(item.amount),payer=cash?(item.user||owner):owner,method=item.payMethod==='存款'?'銀行':item.payMethod||'銀行';
    if(item.ledgerName!==ledger&&!(cash&&item.ledgerName==='日常帳本'))throw Error('連動帳本不符：'+item.id);
    if(!financeOwners().includes(owner)||!financeOwners().includes(payer)||!['銀行','現金','信用卡'].includes(method)||!Number.isFinite(amount)||(action!=='debtAdjust'&&(amount<0||amount===0&&!(action==='debtOpen'&&item.debtKind==='信用卡')))||!/^\d{4}-\d{2}-\d{2}$/.test(item.date))throw Error('連動資料不完整：'+item.id);
    const createdAt=item.createdAt!==undefined&&item.createdAt!==''?Number(item.createdAt):prior?.createdAt??(action==='stockOpen'||action==='debtOpen'?0:Number(item.id)||Date.parse(item.date));
    const r={id:item.id,type:FINANCE_TYPE,ledgerName:ledger,action,owner,payer,method,date:item.date,amount,memo:item.financeMemo||item.content||'',createdAt:Number.isFinite(createdAt)?createdAt:0,updatedAt:ts,isDeleted:false};
    if(stock){r.stockCode=String(item.stockCode||'').trim().toUpperCase();r.stockName=item.stockName||'';r.quantity=Number(item.quantity);r.unitPrice=Number(item.unitPrice);r.fee=Number(item.fee||0);r.tax=Number(item.tax||0);
      if(action==='buy'&&r.quantity===0&&r.unitPrice===0&&amount>0){if(!r.stockCode||!Number.isFinite(r.fee)||r.fee<0||r.fee>amount||r.tax!==0)throw Error('股票總成本無效：'+item.id);r.costOnly=true;return r;}if(!r.stockCode||!Number.isInteger(r.quantity)||r.quantity<=0||!Number.isFinite(r.unitPrice)||r.unitPrice<=0||![r.fee,r.tax].every(v=>Number.isFinite(v)&&v>=0)||Math.abs(fRound(r.quantity*r.unitPrice+(action==='sell'?-r.fee-r.tax:r.fee))-amount)>0.011)throw Error('股票股數、單價或成本不符：'+item.id);
    }else{r.debtName=String(item.debtName||'').trim();r.debtKind=item.debtKind;if(!r.debtName||!['貸款','信用卡'].includes(r.debtKind))throw Error('欠款名稱或種類不完整：'+item.id);
      if(r.debtKind==='貸款'&&LOAN_CATEGORIES.includes(item.loanCategory||prior?.loanCategory))r.loanCategory=item.loanCategory||prior.loanCategory;
      if(['debtOpen','debtAdjust'].includes(action)&&r.debtKind==='信用卡'){const v=item.creditLimit;if(v!==undefined&&v!==''){r.creditLimit=Number(v);if(!Number.isSafeInteger(r.creditLimit)||r.creditLimit<0)throw Error('信用卡額度無效');}else if(prior?.creditLimit!=null)r.creditLimit=prior.creditLimit;}
      if(action==='cardSpend'){if(r.debtKind!=='信用卡'||method!=='信用卡'||!item.dailyMain||!item.dailySub||!item.dailyTarget||owner!==payer)throw Error('刷卡資料不完整：'+item.id);Object.assign(r,{dailyMain:item.dailyMain,dailySub:item.dailySub,dailyTarget:item.dailyTarget,dailyProject:item.dailyProject||'',dailyRepaid:item.dailyRepaid===true||item.dailyRepaid==='true'});}
    }
    if(action==='debtAdjust'){
      r.reviewPending=item.reviewPending===true||item.reviewPending==='true';
      if(r.reviewPending){if(item.correctionTarget===''||item.correctionTarget==null||!Number.isFinite(Number(item.correctionTarget))||Number(item.correctionTarget)<0)throw Error('待校正目標金額無效：'+item.id);r.correctionTarget=Number(item.correctionTarget);}
    }
    return r;
}
async function importUnifiedRows(rows){
    if(isSyncing||pendingLedgerWrites)throw Error('目前正在同步，請稍後再操作。');
    const btn=document.getElementById('importBtn'),exp=document.getElementById('exportBtn'),sel=document.getElementById('globalLedgerSelect');
    pendingLedgerWrites++;btn.disabled=true;exp.disabled=true;sel.disabled=true;const old=btn.innerText;btn.innerText='匯入中…';
    let committed=0;
    try{
        const remote=await latestFinanceRecords(),existing=new Map(remote.map(r=>[String(r.id),r])),next=new Map(existing),pending=[],seen=new Set();let skipped=0,financial=0;
        for(const raw of rows){
            const item={...raw,id:String(raw.id||'').trim()};if(!item.id||!item.date)throw Error('有明細缺少 ID 或日期。');
            if(!/^\d{4}-\d{2}-\d{2}$/.test(item.date)||!Number.isFinite(Number(item.amount))||item.amount==='')throw Error('日期或金額無效：'+item.id);
            if(seen.has(item.id))throw Error('CSV 有重複 ID：'+item.id+'；每筆金融交易只需一列。');seen.add(item.id);
            const prior=existing.get(item.id);
            if(item.financeAction||item.legacyFinanceAction){
                if(item.financeId&&item.financeId!==item.id)throw Error('連動 ID 不一致：'+item.id);
                const record=unifiedFinanceRecord(item,prior,getSyncTimestamp());restoreLinkOptions(record,item,prior);
                // 相同 ID 更新；不同 ID 的庫存快照若已有正式交易，不再疊加。
                if(record.action==='stockOpen'&&!prior&&[...next.values()].some(x=>STOCK_ACTIONS.includes(x.action)&&x.owner===record.owner&&x.stockCode===record.stockCode)){skipped++;continue;}
                if(record.action==='debtOpen'&&!prior&&[...next.values()].some(x=>['debtOpen','debtAdd','repay'].includes(x.action)&&debtKey(x)===debtKey(record))){skipped++;continue;}
                next.set(record.id,record);pending.push({record,daily:financeDailyExpense(record),prior});financial++;continue;
            }
            if(item.financeId||prior||item.id.startsWith('fin_'))throw Error('連動資料缺少交易類型，拒絕當成普通明細覆蓋：'+item.id);
            item.ledgerName=item.ledgerName||currentLedgerName();if(!UNIFIED_LEDGERS.includes(item.ledgerName))throw Error('未知帳本：'+item.ledgerName);
            item.amount=Number(item.amount);item.targetUser=item.targetUser||item.user;
            item.isRepaid=item.isRepaid===true||item.isRepaid==='true';item.isDeleted=false;
            if(needsLegacyNonExpenseMigration(item)){if(item.mainCategory==='結帳'&&!item.subCategory)item.subCategory='結帳';item.mainCategory=NON_EXPENSE_MAIN;}
            if(item.ledgerName==='日常帳本'){const mapped=mappedCategory(item);if(mapped!==item.mainCategory&&appData['大分類'].some(c=>c.name===mapped)&&appData['小分類'].some(c=>c.parentName===mapped&&c.name===item.subCategory))item.mainCategory=mapped;}
            for(const k of ['financeId','financeAction','financeMemo','createdAt','stockCode','stockName','quantity','unitPrice','fee','tax','debtName','debtKind','legacyFinanceAction','legacyTarget','legacyMain','legacySub'])delete item[k];
            pending.push({daily:item});
        }
        financeTotals([...next.values()],true);
        // 一批內主檔及對應現金流一起寫入；失敗後可用同一 CSV 重試。
        for(let i=0;i<pending.length;i+=150){const chunk=pending.slice(i,i+150),batch=writeBatch(db),ts=getSyncTimestamp();let hasCash=false,hasFinance=false;
            for(const {daily,record,prior} of chunk){
                if(record){record.updatedAt=ts;batch.set(doc(db,'manageData',record.id),record);hasFinance=true;}
                if(daily){daily.updatedAt=ts;batch.set(doc(db,'expenses',daily.id),daily);hasCash=true;}
                else if(prior&&CASH_ACTIONS.includes(prior.action)){batch.set(doc(db,'expenses',record.id),{id:record.id,ledgerName:'日常帳本',isDeleted:true,updatedAt:ts},{merge:true});hasCash=true;}
            }
            batch.set(doc(db,'manageData',SYNC_META_DOC_ID),{id:SYNC_META_DOC_ID,type:SYNC_META_TYPE,...(hasCash?{expenseUpdatedAt:ts}:{}),...(hasFinance?{manageUpdatedAt:ts}:{})},{merge:true});await batch.commit();committed+=chunk.length;
        }
        alert(`匯入完成：${pending.length-financial} 筆一般明細、${financial} 筆金融交易（同 ID 已更新）；${skipped} 筆不同 ID 且已有交易的期初資料未重複加入。CSV 未包含的資料保留。`);
    }catch(err){throw Error(err.message+(committed?`（已完成 ${committed} 筆，可重新匯入同檔續作。）`:''));}
    finally{pendingLedgerWrites--;btn.innerText=old;btn.disabled=false;exp.disabled=false;sel.disabled=false;await window.fetchData({manual:true});}
}
window.importDataFromCSV=async function(event){
    const file=event.target.files[0];if(!file)return;
    try{if(!confirm(`匯入「${file.name}」至三個帳本？\n相同 ID 覆蓋，其他既有資料保留。`))return;
        const rows=parseCSV(await file.text());if(rows.length<2)throw Error('CSV 沒有資料。');const headers=rows.shift().map(h=>h.trim().replace(/^\uFEFF/,''));
        if(!['id','date','type','amount','payMethod','user','mainCategory','subCategory'].every(h=>headers.includes(h)))throw Error('CSV 缺少必要欄位。');
        const data=rows.filter(r=>r.some(v=>v!=='')).map(cols=>Object.fromEntries(headers.map((h,i)=>[h,cols[i]??''])));await importUnifiedRows(data);
    }catch(err){alert('匯入失敗：'+err.message);}finally{event.target.value='';}
};
window.importFamilyOpening=async function(){
    if(!confirm('登記 2026/12/11 的夫妻期初持股與國泰、中信信用卡欠款？同一 ID 更新、已有不同 ID 正式交易的股票略過，不會扣除存款。'))return;
    try{await importUnifiedRows(FAMILY_OPENING_ROWS);}catch(err){alert('匯入家庭期初資料失敗：'+err.message);}
};

// ==========================================
// 🚀 快速切換還款狀態
// ==========================================
window.toggleRepayStatus = function(id, currentStatus) {
    if(String(id).startsWith("fin_"))return alert("連動交易請使用編輯功能。");
    if(String(id).startsWith('fin_'))return alert('請使用連動交易的編輯功能。');
    let newStatus = !currentStatus;
    const nowTs = getSyncTimestamp();
    const currentLedger = document.getElementById('globalLedgerSelect').value;
    
    // 樂觀更新本機陣列與快取
    let rawExp = rawExpensesList.find(e => String(e.id) === String(id));
    if (rawExp) {
        rawExp.isRepaid = newStatus;
        rawExp.updatedAt = nowTs;
    }
    let exp = validExpenseData.find(e => e.id.toString() === String(id));
    if (exp) {
        exp.isRepaid = newStatus;
        exp.isRepaidBool = newStatus;
    }
    saveCurrentCache(currentLedger);

    if (document.getElementById('page-home').classList.contains('active')) window.renderDailyList();
    if (document.getElementById('page-charts').classList.contains('active')) window.renderChart();
    if (document.getElementById('page-chart-detail').classList.contains('active')) window.openChartDetail(currentChartDetailLabel, chartDetailSource);
    if (document.getElementById('page-compare').classList.contains('active')) window.renderComparePage();

    return Promise.all([
        setDoc(doc(db, "expenses", String(id)), { isRepaid: newStatus, updatedAt: nowTs }, { merge: true }),
        updateSyncMeta('expense', nowTs)
    ]).catch(err => {
        console.error("狀態更新失敗：", err);
        if (rawExp) rawExp.isRepaid = currentStatus;
        if (exp) {
            exp.isRepaid = currentStatus;
            exp.isRepaidBool = currentStatus;
        }
        saveCurrentCache(currentLedger);
        window.renderDailyList();
    });
};

// ==========================================
// 自訂專案多選下拉選單邏輯
// ==========================================
window.toggleProjectDropdown = function() {
    const opts = document.getElementById('projectSelectOptions');
    opts.style.display = opts.style.display === 'none' ? 'block' : 'none';
};

window.updateProjectSelectLabel = function() {
    const checked = Array.from(document.querySelectorAll('.project-checkbox:checked')).map(cb => cb.value);
    const label = document.getElementById('projectSelectLabel');
    if (!label) return;
    if (checked.includes('全專案') || checked.length === 0) {
        label.innerText = '全專案';
    } else {
        label.innerText = checked.join(', ');
    }
};

window.getSelectedProjects = function() {
    const checked = Array.from(document.querySelectorAll('.project-checkbox:checked')).map(cb => cb.value);
    if (checked.length === 0) return ['全專案'];
    return checked;
};

window.onProjectCheckboxChange = function(checkbox) {
    const val = checkbox.value;
    const allCheckboxes = document.querySelectorAll('.project-checkbox');
    
    if (val === '全專案' && checkbox.checked) {
        allCheckboxes.forEach(cb => { if(cb.value !== '全專案') cb.checked = false; });
    } else if (checkbox.checked) {
        allCheckboxes.forEach(cb => { if(cb.value === '全專案') cb.checked = false; });
    }
    
    let anyChecked = Array.from(allCheckboxes).some(cb => cb.checked);
    if (!anyChecked) {
        allCheckboxes.forEach(cb => { if(cb.value === '全專案') cb.checked = true; });
    }
    window.updateProjectSelectLabel();
    window.renderChart();
};

// ==========================================
// 統計頁：被使用者多選下拉選單邏輯
// ==========================================
window.toggleChartTargetDropdown = function() {
    const opts = document.getElementById('chartTargetSelectOptions');
    opts.style.display = opts.style.display === 'none' ? 'block' : 'none';
};

window.updateChartTargetSelectLabel = function() {
    const checked = Array.from(document.querySelectorAll('.chart-target-checkbox:checked')).map(cb => cb.value);
    const label = document.getElementById('chartTargetSelectLabel');
    if (!label) return;
    if (checked.includes('全被使用者') || checked.length === 0) {
        label.innerText = '全被使用者';
    } else {
        label.innerText = checked.join(', ');
    }
};

window.getSelectedChartTargets = function() {
    const checked = Array.from(document.querySelectorAll('.chart-target-checkbox:checked')).map(cb => cb.value);
    if (checked.length === 0) return ['全被使用者'];
    return checked;
};

window.onChartTargetCheckboxChange = function(checkbox) {
    const val = checkbox.value;
    const allCheckboxes = document.querySelectorAll('.chart-target-checkbox');
    
    if (val === '全被使用者' && checkbox.checked) {
        allCheckboxes.forEach(cb => { if(cb.value !== '全被使用者') cb.checked = false; });
    } else if (checkbox.checked) {
        allCheckboxes.forEach(cb => { if(cb.value === '全被使用者') cb.checked = false; });
    }
    
    let anyChecked = Array.from(allCheckboxes).some(cb => cb.checked);
    if (!anyChecked) {
        allCheckboxes.forEach(cb => { if(cb.value === '全被使用者') cb.checked = true; });
    }
    window.updateChartTargetSelectLabel();
    window.renderChart();
};

// ==========================================
// 比較頁：區分使用者多選下拉選單邏輯
// ==========================================
window.toggleCompareUserDropdown = function() {
    const opts = document.getElementById('compareUserSelectOptions');
    opts.style.display = opts.style.display === 'none' ? 'block' : 'none';
};

window.updateCompareUserSelectLabel = function() {
    const checked = Array.from(document.querySelectorAll('.compare-user-checkbox:checked')).map(cb => cb.value);
    const label = document.getElementById('compareUserSelectLabel');
    if (!label) return;
    if (checked.includes('總和 (不區分)') || checked.length === 0) {
        label.innerText = '總和 (不區分)';
    } else {
        label.innerText = checked.join(', ');
    }
};

window.getSelectedCompareUsers = function() {
    const checked = Array.from(document.querySelectorAll('.compare-user-checkbox:checked')).map(cb => cb.value);
    if (checked.length === 0) return ['總和 (不區分)'];
    return checked;
};

window.onCompareUserCheckboxChange = function(checkbox) {
    const val = checkbox.value;
    const allCheckboxes = document.querySelectorAll('.compare-user-checkbox');
    
    if (val === '總和 (不區分)' && checkbox.checked) {
        allCheckboxes.forEach(cb => { if(cb.value !== '總和 (不區分)') cb.checked = false; });
    } else if (checkbox.checked) {
        allCheckboxes.forEach(cb => { if(cb.value === '總和 (不區分)') cb.checked = false; });
    }
    
    let anyChecked = Array.from(allCheckboxes).some(cb => cb.checked);
    if (!anyChecked) {
        allCheckboxes.forEach(cb => { if(cb.value === '總和 (不區分)') cb.checked = true; });
    }
    window.updateCompareUserSelectLabel();
    window.renderComparePage();
};

// ==========================================
// 系統啟動與自動省額度資料同步
// ==========================================
document.addEventListener('DOMContentLoaded', function() {
    // 優先恢復上次使用的帳本，避免第一次抓錯帳本導致雙倍讀取
    const savedLedger = localStorage.getItem('bk_v2_last_ledger');
    const globalSel = document.getElementById('globalLedgerSelect');
    if (savedLedger && globalSel) {
        if (!Array.from(globalSel.options).some(o => o.value === savedLedger)) {
            const opt = document.createElement('option');
            opt.value = savedLedger;
            opt.textContent = ledgerDisplayName(savedLedger);
            globalSel.appendChild(opt);
        }
        globalSel.value = savedLedger;
    }

    try {
        initUI();
        initDateSelects();
        initBudgetUI();
        initFinanceUI();
        initUnifiedEntry();
        const syncBtn = document.getElementById('forceSyncBtn');
        syncBtn.disabled = false;
        syncBtn.onclick = e => {
            if(quotaBlocked()){
                if(!confirm('今日讀取額度已達上限。若已恢復額度，確定再試一次同步？'))return;
                localStorage.removeItem(QUOTA_DAY_KEY);
            }
            const force=e.shiftKey&&confirm('完整同步會重新讀取資料，確定執行？');
            window.fetchData({manual:true,force});
        };
        window.fetchData();
    } catch (err) {
        console.error('Startup Error:', err);
        setSyncStatus('啟動失敗：' + err.message, true);
    } 

    // 切回網頁或解除手機鎖定時，自動靜默檢查有無新資料（最多花 1 次讀取）
    document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible' && Date.now() - lastAutoCheckTime > SYNC_CHECK_INTERVAL && !quotaBlocked()) {
            window.fetchData({ silent: true });
        }
    });
});

function processAndRenderAll() {
    appData['帳本'] = availableLedgers();
    appData['使用者'] = rawManageList.filter(d => d.type === '使用者');
    appData['大分類'] = rawManageList.filter(d => d.type === '大分類' && d.name !== '結帳' && (!d.ledgerName || d.ledgerName === currentLedgerName()));
    appData['小分類'] = rawManageList
        .filter(d => d.type === '小分類' && (!d.ledgerName || d.ledgerName === currentLedgerName()) && !(d.parentName === '結帳' && d.name === '結帳'))
        .map(d => (d.parentName === '結帳' ? { ...d, parentName: NON_EXPENSE_MAIN } : d));
    appData['專案'] = rawManageList.filter(d => d.type === '專案');
    if(currentLedgerName()==='日常帳本'){
      appData['大分類'].push({id:'builtin_stock_main_checkout',name:'結帳',icon:'📝',builtin:true});
      appData['小分類'].push({id:'builtin_stock_sub_checkout',name:'結帳',parentName:'結帳',icon:'📝',builtin:true});
    } 

    // 統一建立內建大項目「*非支出*」及其 5 個小項目
    if (!appData['大分類'].find(c => c.name === NON_EXPENSE_MAIN)) {
        appData['大分類'].push({ id: 'non_expense_main', name: NON_EXPENSE_MAIN, parentName: '', icon: '🔁', color: '' });
    }
    const defaultNonExpenseSubs = [
        { id: 'non_exp_transfer', name: '轉帳', icon: '💸' },
        { id: 'non_exp_checkout', name: '結帳', icon: '📝' },
        { id: 'non_exp_cc', name: '繳信用卡', icon: '💳' },
        { id: 'non_exp_deposit', name: '現金存入', icon: '🏦' },
        { id: 'non_exp_withdraw', name: '現金轉出', icon: '💵' }
    ];
    defaultNonExpenseSubs.forEach(sub => {
        if (!appData['小分類'].find(c => c.parentName === NON_EXPENSE_MAIN && c.name === sub.name)) {
            appData['小分類'].push({ id: sub.id, name: sub.name, parentName: NON_EXPENSE_MAIN, icon: sub.icon, color: '' });
        }
    });

    // 股票專用分類只在股票帳本加入；不寫入、不修改家庭分類。
    if (isFinanceLedger()) {
        for (const [name,icon,subs] of (isStockLedger()?STOCK_CATEGORY_DEFS:[['貸款債務','🏦',['期初貸款','新增貸款','貸款還款','歷史貸款還款','校正']],['信用卡債務','💳',['期初信用卡','新增信用卡欠款','信用卡還款','歷史信用卡還款','刷卡消費','校正']]])) {
            if (!appData['大分類'].some(c=>c.name===name)) appData['大分類'].unshift({id:'builtin_stock_main_'+name,name,icon,builtin:true});
            for (const sub of subs) if (!appData['小分類'].some(c=>c.parentName===name&&c.name===sub)) appData['小分類'].push({id:'builtin_stock_sub_'+sub,name:sub,parentName:name,icon,builtin:true});
        }
    }
    if(currentLedgerName()==='日常帳本'){
      for(const [main,sub] of [[NON_EXPENSE_MAIN,'股票買進'],[NON_EXPENSE_MAIN,'股票賣出'],[NON_EXPENSE_MAIN,'歷史股票支出'],[NON_EXPENSE_MAIN,'歷史股票收入'],['固定支出','貸款'],[NON_EXPENSE_MAIN,'繳信用卡'],[NON_EXPENSE_MAIN,'存入存款'],[NON_EXPENSE_MAIN,'取出存款'],[NON_EXPENSE_MAIN,'預留房租'],[NON_EXPENSE_MAIN,'解除房租預留'],['固定支出','房租']]){
        if(!appData['大分類'].some(x=>x.name===main))appData['大分類'].push({id:'builtin_stock_main_'+main,name:main,icon:'🏦'});
        if(!appData['小分類'].some(x=>x.parentName===main&&x.name===sub))appData['小分類'].push({id:'builtin_stock_sub_'+sub,name:sub,parentName:main,icon:'💰'});
      }
    }
    if(isStockLedger()){if(!appData['大分類'].some(c=>c.name==='存款'))appData['大分類'].push({id:'builtin_stock_main_savings',name:'存款',icon:'💰'});for(const name of ['存入存款','取出存款','存款校正'])if(!appData['小分類'].some(c=>c.parentName==='存款'&&c.name===name))appData['小分類'].push({id:'builtin_stock_sub_'+name,name,parentName:'存款',icon:'💰'});}
    refreshLedgerMode();
    validExpenseData = [];
    exceptionExpenseData = [];
    
    const viewExpenses=isFinanceLedger()?[...rawExpensesList.filter(e=>!e.financeId),...financeRecords().filter(r=>r.ledgerName===currentLedgerName()&&!(r.reviewPending===true&&['debtAdjust','saveAdjust'].includes(r.action))).map(financeViewExpense)]:rawExpensesList;
    viewExpenses.forEach(rawItem => {
        if (rawItem.isDeleted === true || rawItem.ledgerName !== currentLedgerName()) return;
        let e = { ...rawItem };
        if (e.date) {
            let dateStr = String(e.date);
            if (dateStr.includes('T')) {
                let d = new Date(dateStr); 
                if (!isNaN(d.getTime())) e.date = formatDate(d);
            } else {
                e.date = dateStr.substring(0, 10);
            }
        }
        // 轉換舊有的 '存款' 為 '銀行'
        e.payMethod = String(e.payMethod || '現金');
        if (e.payMethod === '存款') e.payMethod = '銀行';

        // 相容舊資料：將原本獨立的結帳與非支出分類自動歸入 *非支出*
        if (needsLegacyNonExpenseMigration(e)) {
            if (e.mainCategory === '結帳' && !e.subCategory) e.subCategory = '結帳';
            e.mainCategory = NON_EXPENSE_MAIN;
        }

        if(e.ledgerName==='日常帳本' && e.type==='支出' && (e.mainCategory==='結帳'||(e.mainCategory===NON_EXPENSE_MAIN&&e.subCategory==='結帳'))){e.mainCategory='結帳';e.subCategory='結帳';}
        let rawTarget = e.targetUser || e.user || '';
        e.parsedTargets = rawTarget.split(',').map(x=>x.trim()).filter(x=>x);
        e.isShared = (!e.financeId || ['cardSpend','rentPay'].includes(e.financeAction)) && (e.parsedTargets.length > 1 || (e.parsedTargets.length === 1 && e.parsedTargets[0] !== e.user));
        e.isRepaidBool = e.isRepaid === true || e.isRepaid === 'true';

        let reason = getExceptionReason(e);
        if (reason) { e.exceptionReason = reason; exceptionExpenseData.push(e); } 
        else { validExpenseData.push(e); }
    });
    
    refreshCashCorrectionAmounts();
    window.renderManageLists();
    refreshBudgetEditor();
    updateChartDropdowns(); 
    initCompareDropdowns(); 
    
    renderCalendar();
    window.renderChart();
    window.renderDailyList(); 
    renderFinancePanel();
    renderFundPanel();
    renderFinanceInsights();
    renderFundsOverview();
    window.renderExceptionList();

    if (document.getElementById('page-chart-detail').classList.contains('active')) window.openChartDetail(currentChartDetailLabel, chartDetailSource);
    if (document.getElementById('page-compare').classList.contains('active')) window.renderComparePage();
}

function setSyncStatus(message, error=false) {
    const el = document.getElementById('syncStatus');
    if (el) { el.textContent = message; el.classList.toggle('sync-error', error); }
}
window.fetchData = async function(options = {}) {
    if(isSyncing||pendingLedgerWrites)return;
    const syncBtn=document.getElementById('forceSyncBtn'),globalSel=document.getElementById('globalLedgerSelect');
    const main=document.querySelector('.app-main'),expBtn=document.getElementById('exportBtn'),impBtn=document.getElementById('importBtn');
    let ledger=globalSel?.value||'日常帳本';
    const keys=getCacheKeys(ledger),cachedManage=safeLocalGetJson(keys.manageData,null),initial=cachedLedger(ledger);
    const manageTs=Array.isArray(cachedManage)?Number(localStorage.getItem(keys.manageSync)||0)||0:0;
    const hasCache=Array.isArray(cachedManage)&&initial.rows!==null;
    const complete=hasCache&&manageTs>0&&initial.ts>0;
    const last=Number(localStorage.getItem(LAST_CHECK_KEY)||0);
    safeLocalSet(keys.lastLedger,ledger);
    rawManageList=Array.isArray(cachedManage)?cachedManage:[];
    rawExpensesList=initial.rows||[];
    isSyncing=true;lastAutoCheckTime=Date.now();
    if(syncBtn)syncBtn.disabled=true;if(globalSel)globalSel.disabled=true;
    if(expBtn)expBtn.disabled=true;if(impBtn)impBtn.disabled=true;
    try{
        if(!options.silent||!hasCache){try{processAndRenderAll();}catch(e){console.warn('快取顯示失敗',e);}}
        if(globalSel&&globalSel.value!==ledger){if(!Array.from(globalSel.options).some(o=>o.value===ledger))globalSel.add(new Option(ledgerDisplayName(ledger),ledger));globalSel.value=ledger;}
        if(quotaBlocked()){setSyncStatus('讀取額度已滿 · '+(hasCache?'本機資料':'尚無本機資料'),true);return;}
        if(complete&&!options.manual&&!options.force&&Date.now()-last<SYNC_CHECK_INTERVAL){setSyncStatus('本機資料 · '+new Date(last).toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'}));return;}
        setSyncStatus('增量同步中…');if(main)main.inert=true;
        if(!hasCache)document.getElementById('expenseList').innerHTML='<div class="empty-state">資料與資料庫同步中...</div>';
        const meta=await readSyncMeta(),remoteManageTs=Number(meta.manageUpdatedAt||0),remoteExpTs=Number(meta.expenseUpdatedAt||0);
        if(options.force||!manageTs||remoteManageTs>manageTs){
            const snap=await getDocs(collection(db,'manageData'));
            rawManageList=snap.docs.map(d=>d.data()).filter(d=>d.id!==SYNC_META_DOC_ID&&d.type!==SYNC_META_TYPE);
            saveSyncedArray(keys.manageData,keys.manageSync,rawManageList,remoteManageTs);
            financeReadCache={version:remoteManageTs,rows:financeRecords()};
        }
        if(!availableLedgers().some(l=>l.name===ledger)){
            ledger=availableLedgers()[0].name;
            if(globalSel){if(!Array.from(globalSel.options).some(o=>o.value===ledger))globalSel.add(new Option(ledgerDisplayName(ledger),ledger));globalSel.value=ledger;}
            safeLocalSet(keys.lastLedger,ledger);
        }
        // All existing ledger caches share a single delta query; never download the same changes per ledger.
        const names=[...new Set([ledger,...availableLedgers().map(l=>l.name)])];
        const caches=names.map(name=>({name,...cachedLedger(name)}));
        const stale=caches.filter(c=>c.rows!==null&&c.ts>0&&c.ts<remoteExpTs&&!(options.force&&c.name===ledger));
        if(stale.length){
            const since=Math.max(1,Math.min(...stale.map(c=>c.ts))-60000);
            const snap=await getDocs(query(collection(db,'expenses'),where('updatedAt','>',since)));
            const changed=snap.docs.map(d=>({...d.data(),id:String(d.data().id||d.id)}));
            for(const c of stale){c.rows=applyExpenseDelta(c.rows,changed,c.name);saveSyncedArray(c.k.expData,c.k.expSync,c.rows,remoteExpTs);}
        }
        const target=caches.find(c=>c.name===ledger);
        if(options.force||!target.ts||target.rows===null){
            const snap=await getDocs(query(collection(db,'expenses'),where('ledgerName','==',ledger)));
            target.rows=snap.docs.map(d=>d.data()).filter(d=>!d.isDeleted);
            saveSyncedArray(target.k.expData,target.k.expSync,target.rows,remoteExpTs);
        }
        rawExpensesList=target.rows||[];
        await migrateLegacyNonExpenseData(ledger);
        processAndRenderAll();
        safeLocalSet(LAST_CHECK_KEY,String(Date.now()));
        setSyncStatus('雲端已同步 · '+new Date().toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'}));
    }catch(err){
        console.error('Fetch Data Error:',err);
        setSyncStatus(isQuotaError(err)?'讀取額度已滿 · 保留本機資料':'同步失敗 · '+err.message,true);
        if(!hasCache){const list=document.getElementById('expenseList');if(list)list.textContent='無法載入雲端資料，請稍後同步。';}
    }finally{
        isSyncing=false;if(syncBtn)syncBtn.disabled=false;if(globalSel)globalSel.disabled=false;
        if(main)main.inert=false;if(expBtn)expBtn.disabled=false;if(impBtn)impBtn.disabled=false;
    }
};

// ==========================================
// 工具函數
// ==========================================
function formatDate(d) {
    let month = '' + (d.getMonth() + 1), day = '' + d.getDate(), year = d.getFullYear();
    if (month.length < 2) month = '0' + month;
    if (day.length < 2) day = '0' + day;
    return [year, month, day].join('-');
}

window.formatSlashDate = function(dateStr) {
    if (!dateStr) return '';
    let parts = dateStr.split('-');
    if (parts.length === 3) {
        return `${parts[0]}/${parseInt(parts[1], 10)}/${parseInt(parts[2], 10)}`;
    }
    return dateStr;
};

function formatSignedCurrency(val) {
    const num = Number(val) || 0;
    return `${num < 0 ? '-' : ''}$${Math.abs(num).toLocaleString()}`;
}

function getRandomColor() {
    const letters = '0123456789ABCDEF';
    let color = '#';
    for (let i = 0; i < 6; i++) color += letters[Math.floor(Math.random() * 16)];
    return color;
}

function getUserColorStyle(username) {
    let userObj = appData['使用者'].find(u => u.name === username);
    let hex = (userObj && userObj.color) ? userObj.color : '#1976d2'; 
    if(/^#[0-9A-F]{6}$/i.test(hex)) {
        let r = parseInt(hex.slice(1, 3), 16);
        let g = parseInt(hex.slice(3, 5), 16);
        let b = parseInt(hex.slice(5, 7), 16);
        return `background-color: rgba(${r}, ${g}, ${b}, 0.15); color: ${hex}; border: 1px solid rgba(${r}, ${g}, ${b}, 0.3);`;
    }
    return `background-color: #e3f2fd; color: #1976d2; border: 1px solid #bbdefb;`;
}

function getIcon(categoryName, type) {
    if (type === '大分類') {
        let cat = appData['大分類'].find(c => c.name === categoryName);
        return cat && cat.icon ? cat.icon : '📁';
    } else if (type === '小分類') {
        let sub = appData['小分類'].find(c => c.name === categoryName);
        if (sub) {
            if (sub.icon) return sub.icon;
            let parentCat = appData['大分類'].find(c => c.name === sub.parentName);
            return parentCat && parentCat.icon ? parentCat.icon : '📁';
        }
        return '🏷️';
    }
    return '📁';
}

function isCheckoutRecord(e) {
    return !(e.type==='支出'&&e.mainCategory==='結帳'&&e.subCategory==='結帳') && (String(e.mainCategory || '').includes('結帳') || String(e.subCategory || '').includes('結帳'));
}

function isTransferRecord(e) {
    if(e.financeId&&ALLOCATION_ACTIONS.includes(e.financeAction))return true;
    if(e.ledgerName==='日常帳本'&&e.financeId&&['buy','sell','legacyStockOut','legacyStockIn'].includes(e.financeAction))return true;
    return String(e.mainCategory || '') === '轉帳' || String(e.subCategory || '') === '轉帳';
}

function isCreditCardPayRecord(e) {
    return String(e.subCategory || '') === '繳信用卡' && e.type === '支出';
}

function isCashDepositRecord(e) {
    return String(e.mainCategory || '') === '現金存入' || String(e.subCategory || '') === '現金存入';
}

function isCashWithdrawRecord(e) {
    return String(e.mainCategory || '') === '現金轉出' || String(e.subCategory || '') === '現金轉出';
}

function getExceptionReason(exp) {
    let reasons = [];
    if (!appData['使用者'].find(u => u.name === exp.user)) reasons.push("付款人");
    
    let tUsers = exp.parsedTargets || [];
    let invalidTarget = tUsers.find(tu => !appData['使用者'].find(u => u.name === tu));
    if (invalidTarget) reasons.push("被使用者");
    
    if (String(exp.mainCategory || '').includes('校正') && String(exp.subCategory || '') === '未選擇小項目') return "請為手動校正差額選擇正確的分類";

    if (!appData['大分類'].find(c => c.name === exp.mainCategory)) reasons.push("大分類");
    if (!appData['小分類'].find(c => c.name === exp.subCategory)) reasons.push("小分類");
    if (reasons.length > 0) return `缺少 ${reasons.join('、')} 資料`;
    return null;
}

// ==========================================
// 初始化 UI 與事件綁定
// ==========================================
function initUI() {
    document.querySelectorAll('.bottom-nav .nav-item').forEach(item => {
        item.onclick = function() {
            document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
            document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
            this.classList.add('active');
            
            const target = this.getAttribute('data-target');
            document.getElementById(target).classList.add('active');

            const titleMap = { 'page-home': '日概況', 'page-funds': '資金狀況', 'page-charts': '統計分析', 'page-manage': '項目管理', 'page-exceptions': '異常資料', 'page-compare': '數據比較' };
            document.getElementById('headerTitle').innerText = isFinanceLedger() ? this.querySelector('span').textContent : (titleMap[target] || '');
            if(target.startsWith('page-finance-')) { renderFinancePanel(); renderFundPanel(); renderFinanceInsights(); }
            
            if(target === 'page-home' && isStockLedger()) window.renderDailyList();
            if(target === 'page-funds') renderFundsOverview();
            if(target === 'page-charts') window.renderChart();
            if(target === 'page-manage') {
                document.querySelectorAll('.manage-tabs .tab-item').forEach(t => t.classList.remove('active'));
                document.querySelectorAll('.manage-content').forEach(c => c.classList.remove('active'));
                document.querySelector('.manage-tabs .tab-item[data-target="manage-content-users"]').classList.add('active');
                document.getElementById('manage-content-users').classList.add('active');
                window.renderManageLists();
            }
            if(target === 'page-exceptions') window.renderExceptionList();
            if(target === 'page-compare') {
                initCompareDropdowns();
                window.renderComparePage();
            }
        };
    });

    fEl('settingsBtn').onclick=()=>{if(isSyncing||pendingLedgerWrites)return;document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id==='page-manage'));document.querySelectorAll('.nav-item').forEach(n=>n.classList.remove('active'));fEl('headerTitle').textContent='設定';document.querySelector('[data-target="manage-content-users"]').click();window.renderManageLists();};
    document.getElementById('backToChartBtn').onclick = () => {
        document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
        document.getElementById('page-charts').classList.add('active');
        document.getElementById('headerTitle').innerText = '統計分析';
    };

    document.querySelectorAll('.manage-tabs .tab-item').forEach(tab => {
        tab.onclick = function() {
            document.querySelectorAll('.manage-tabs .tab-item').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.manage-content').forEach(c => c.classList.remove('active'));
            this.classList.add('active');
            document.getElementById(this.getAttribute('data-target')).classList.add('active');
        };
    });

    document.getElementById('prevMonth').onclick = () => { currentCalDate.setMonth(currentCalDate.getMonth() - 1); renderCalendar(); };
    document.getElementById('nextMonth').onclick = () => { currentCalDate.setMonth(currentCalDate.getMonth() + 1); renderCalendar(); };

    const inOutSel = document.getElementById('chartInOutSelect');
    const timeSel = document.getElementById('chartTimeSelect');
    const yearSel = document.getElementById('chartYearSelect');
    const monthSel = document.getElementById('chartMonthSelect');
    const userSel = document.getElementById('chartUserSelect');
    const chartShowCheckout = document.getElementById('chartShowCheckout');
    const chartShowTransfer = document.getElementById('chartShowTransfer');
    const chartShowUnrepaid = document.getElementById('chartShowUnrepaid');
    
    const chartStartDate = document.getElementById('chartStartDate');
    const chartEndDate = document.getElementById('chartEndDate');
    if(chartStartDate) { chartStartDate.value = formatDate(new Date()); chartStartDate.addEventListener('change', window.renderChart); }
    if(chartEndDate) { chartEndDate.value = formatDate(new Date()); chartEndDate.addEventListener('change', window.renderChart); }

    if(chartShowCheckout) {
        chartShowCheckout.checked = localStorage.getItem('chartShowCheckout') === 'true';
        chartShowCheckout.addEventListener('change', function() {
            document.getElementById('chartShowTransfer').checked=this.checked; localStorage.setItem('chartShowTransfer',this.checked); localStorage.setItem('chartShowCheckout', this.checked);
            window.renderChart();
        });
    }
    
    if(chartShowTransfer) {
        chartShowTransfer.checked = localStorage.getItem('chartShowTransfer') === 'true';
        chartShowTransfer.addEventListener('change', function() {
            localStorage.setItem('chartShowTransfer', this.checked);
            window.renderChart();
        });
    }
    
    if(chartShowUnrepaid) {
        chartShowUnrepaid.checked = localStorage.getItem('chartShowUnrepaid') === 'true';
        chartShowUnrepaid.addEventListener('change', function() {
            localStorage.setItem('chartShowUnrepaid', this.checked);
            window.renderChart();
        });
    }

    [inOutSel, userSel].forEach(el => {
        if(el) el.addEventListener('change', window.renderChart);
    });

    if(timeSel) {
        timeSel.addEventListener('change', () => {
            currentChartTime = timeSel.value;
            const customRange = document.getElementById('chartCustomDateRange');
            yearSel.style.display = 'none'; 
            monthSel.style.display = 'none';
            if(customRange) customRange.style.display = 'none';

            if (currentChartTime === '歷年') {
            } else if (currentChartTime === '當年') {
                yearSel.style.display = 'inline-block';
            } else if (currentChartTime === '本月' || currentChartTime === '曆月') { 
                yearSel.style.display = 'inline-block'; 
                monthSel.style.display = 'inline-block';
            } else if (currentChartTime === '自訂區間') {
                if(customRange) customRange.style.display = 'flex';
            }
            window.renderChart();
        });
    }
    
    if(yearSel) {
        yearSel.addEventListener('change', () => { updateChartMonthDropdown(); window.renderChart(); });
    }
    if(monthSel) {
        monthSel.addEventListener('change', window.renderChart);
    }

    const compModeSel = document.getElementById('compareModeSelect');
    const compBaseYear = document.getElementById('compareBaseYear');
    const compEndYear = document.getElementById('compareEndYear');
    const compRangeLabel = document.getElementById('compareRangeLabel');
    const compMonth = document.getElementById('compareMonth');
    const compareShowCheckout = document.getElementById('compareShowCheckout');
    const compareShowTransfer = document.getElementById('compareShowTransfer');
    const compareShowUnrepaid = document.getElementById('compareShowUnrepaid');

    if(compareShowCheckout) {
        compareShowCheckout.checked = localStorage.getItem('compareShowCheckout') === 'true';
        compareShowCheckout.addEventListener('change', function() { document.getElementById('compareShowTransfer').checked=this.checked; localStorage.setItem('compareShowTransfer',this.checked); localStorage.setItem('compareShowCheckout', this.checked); window.renderComparePage(); });
    }
    if(compareShowTransfer) {
        compareShowTransfer.checked = localStorage.getItem('compareShowTransfer') === 'true';
        compareShowTransfer.addEventListener('change', function() { localStorage.setItem('compareShowTransfer', this.checked); window.renderComparePage(); });
    }
    if(compareShowUnrepaid) {
        compareShowUnrepaid.checked = localStorage.getItem('compareShowUnrepaid') === 'true';
        compareShowUnrepaid.addEventListener('change', function() { localStorage.setItem('compareShowUnrepaid', this.checked); window.renderComparePage(); });
    }

    if(compModeSel) {
        compModeSel.addEventListener('change', () => {
            compareMode = compModeSel.value;
            if(compRangeLabel) compRangeLabel.style.display = (compareMode === 'year') ? 'inline-block' : 'none';
            if(compEndYear) compEndYear.style.display = (compareMode === 'year') ? 'inline-block' : 'none';
            if(compMonth) compMonth.style.display = (compareMode === 'month') ? 'inline-block' : 'none';
            window.renderComparePage();
        });
    }
    [compBaseYear, compEndYear, compMonth].forEach(el => {
        if(el) el.addEventListener('change', window.renderComparePage);
    });

    const addModalUserSel = document.getElementById('user');
    if (addModalUserSel) {
        addModalUserSel.addEventListener('change', function() {
            document.getElementById('targetUser').value = this.value;
        });
    }

    document.getElementById('fabAddBtn').onclick = () => {
        if(isFinanceLedger())return openFinanceForm(isStockLedger()?'buy':'repay',null,{date:formatDate(new Date())});
        openDailyEntry();
    };
    window.openDailyEntry = openDailyEntry;
    function openDailyEntry(){
        document.getElementById('expenseForm').reset();
        document.getElementById('expenseId').value = Date.now();
        document.getElementById('expenseOperation').value = 'add';
        document.getElementById('submitBtn').innerText = '儲存';
        document.getElementById('date').value = selectedDateStr; 
        document.getElementById('payMethod').value = '';
        for(const id of ['user','targetUser','mainCategory','subCategory'])document.getElementById(id).value='';
        document.getElementById('isRepaidCheckbox').checked = false;
        window.updateFormDropdowns();
        refreshDailyCardSelect('');
        document.getElementById('addModal').style.display = 'flex';
    }
    
    document.getElementById('closeModalBtn').onclick = () => document.getElementById('addModal').style.display = 'none';
    
    window.onclick = function(e) { 
        // 外側點擊只關閉下拉選單，不關閉彈窗。

        const customProjectSelect = document.getElementById('customProjectSelect');
        if (customProjectSelect && !customProjectSelect.contains(e.target)) {
            const opts = document.getElementById('projectSelectOptions');
            if (opts) opts.style.display = 'none';
        }
        
        const customChartTargetSelect = document.getElementById('customChartTargetSelect');
        if (customChartTargetSelect && !customChartTargetSelect.contains(e.target)) {
            const optsTarget = document.getElementById('chartTargetSelectOptions');
            if (optsTarget) optsTarget.style.display = 'none';
        }

        const customCompareUserSelect = document.getElementById('customCompareUserSelect');
        if (customCompareUserSelect && !customCompareUserSelect.contains(e.target)) {
            const optsComp = document.getElementById('compareUserSelectOptions');
            if (optsComp) optsComp.style.display = 'none';
        }
    };

    const globalSel = document.getElementById('globalLedgerSelect');
    if(globalSel) globalSel.addEventListener('change', () => {
        if(isSyncing || pendingLedgerWrites || document.getElementById('importBtn').disabled || document.querySelector('.modal[style*="flex"]')) {
            globalSel.value=localStorage.getItem('bk_v2_last_ledger')||'日常帳本';
            alert('目前有資料正在處理，請完成後再切換帳本。');return;
        }
        if(budgetDirty && !confirm('尚有未儲存的預算修改，確定切換帳本？')) {
            globalSel.value=localStorage.getItem('bk_v2_last_ledger')||'日常帳本';return;
        }
        budgetDirty=false;
        // 統計明細屬於舊帳本，切換時返回統計首頁。
        if(document.getElementById('page-chart-detail').classList.contains('active')) document.getElementById('backToChartBtn').click();
        refreshLedgerMode();
        window.fetchData();
    });

    const mainCatSel = document.getElementById('mainCategory');
    if(mainCatSel) {
        mainCatSel.addEventListener('change', () => {
            document.getElementById('subCategory').value='';
            window.updateFormSubCategory();
        });
    }

    const subCatSel = document.getElementById('subCategory');
    if(subCatSel) {
        subCatSel.addEventListener('change', () => {
            if (isStockLedger() && ['股票買進','券商手續費','證券交易稅','其他交易費用'].includes(subCatSel.value)) {
                document.querySelector('select[name="type"]').value='expense';
                document.getElementById('payMethod').value='銀行';
            } else if (isStockLedger() && ['股票賣出','現金股利','其他投資收入'].includes(subCatSel.value)) {
                document.querySelector('select[name="type"]').value='income';
                document.getElementById('payMethod').value='銀行';
            } else if (subCatSel.value === '現金存入') {
                document.getElementById('payMethod').value = '現金';
                document.querySelector('select[name="type"]').value = 'expense';
            } else if (subCatSel.value === '現金轉出') {
                document.getElementById('payMethod').value = '銀行';
                document.querySelector('select[name="type"]').value = 'expense';
            } else if (subCatSel.value === '繳信用卡') {
                document.querySelector('select[name="type"]').value = 'expense';
            }
        });
    }
    
    const adjInput = document.getElementById('adjActualBalance');
    if(adjInput) {
        adjInput.addEventListener('input', function() {
            let actual = Number(this.value) || 0;
            let type = document.getElementById('adjAccountType').value;
            let sysBal = type === '現金' ? currentSysBalances.cash : (type === '銀行' ? currentSysBalances.bank : currentSysBalances.credit);
            
            let diff = actual - sysBal;
            let display = document.getElementById('adjDiffDisplay');
            if (diff > 0) {
                display.innerHTML = `差額: <span style="color:#4CAF50;">+$${diff.toLocaleString()}</span>`;
            } else if (diff < 0) {
                display.innerHTML = `差額: <span style="color:#ef5350;">-$${Math.abs(diff).toLocaleString()}</span>`;
            } else {
                display.innerHTML = `差額：$0`;
            }
        });
    }
}

function initDateSelects() {
    const now = new Date();
    const currentY = now.getFullYear();
    
    const calY = document.getElementById('calYearSelect');
    const calM = document.getElementById('calMonthSelect');
    if (calY && calM) {
        let yHtml = '';
        for(let y = currentY - 5; y <= currentY + 5; y++) yHtml += `<option value="${y}">${y}年</option>`;
        calY.innerHTML = yHtml;
        calY.value = currentY;

        let mHtml = '';
        for(let m = 1; m <= 12; m++) mHtml += `<option value="${m}">${m}月</option>`;
        calM.innerHTML = mHtml;
        calM.value = now.getMonth() + 1;

        calY.addEventListener('change', () => { currentCalDate.setFullYear(parseInt(calY.value, 10)); renderCalendar(); });
        calM.addEventListener('change', () => { currentCalDate.setMonth(parseInt(calM.value, 10) - 1); renderCalendar(); });
    }
}

function initCompareDropdowns() {
    const baseYear = document.getElementById('compareBaseYear');
    const endYear = document.getElementById('compareEndYear');
    if(!baseYear || !endYear) return;

    let uniqueYears = Array.from(new Set(validExpenseData.map(e => {
        if(!e.date) return null;
        return String(e.date).split('-')[0];
    }).filter(Boolean))).sort();
    
    if(uniqueYears.length === 0) uniqueYears = [new Date().getFullYear().toString()];

    let yHtml = uniqueYears.map(y => `<option value="${y}">${y}年</option>`).join('');
    baseYear.innerHTML = yHtml;
    endYear.innerHTML = yHtml;

    baseYear.value = uniqueYears[uniqueYears.length - 1];
    
    if (uniqueYears.length > 1) {
        endYear.value = uniqueYears[uniqueYears.length - 2];
    } else {
        endYear.value = uniqueYears[uniqueYears.length - 1];
    }
}

function updateChartDropdowns() {
    const ys = document.getElementById('chartYearSelect');
    const ms = document.getElementById('chartMonthSelect');
    const userSel = document.getElementById('chartUserSelect');
    
    if(!ys || !ms || !userSel) return;

    const currentSelectedUser = userSel.value || '全付款人';
    let uniqueUsers = new Set();
    validExpenseData.forEach(e => { if(e.user) uniqueUsers.add(e.user); });
    userSel.innerHTML = `<option value="全付款人">全付款人</option>`;
    Array.from(uniqueUsers).sort().forEach(u => userSel.innerHTML += `<option value="${u}">${u}</option>`);
    if (uniqueUsers.has(currentSelectedUser)) userSel.value = currentSelectedUser; else userSel.value = '全付款人';

    let currentSelectedTargets = [];
    if (document.querySelectorAll('.chart-target-checkbox').length > 0) {
        currentSelectedTargets = window.getSelectedChartTargets();
    } else {
        currentSelectedTargets = ['全被使用者'];
    }

    let uniqueTargets = new Set(isFinanceLedger()?[]:BUDGET_GROUPS);
    validExpenseData.forEach(e => { 
        if(e.parsedTargets) e.parsedTargets.forEach(tu => uniqueTargets.add(tu));
    });
    
    let targetOptionsHtml = '';
    let isAllTargetChecked = currentSelectedTargets.includes('全被使用者') ? 'checked' : '';
    targetOptionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
        <input type="checkbox" class="chart-target-checkbox" value="全被使用者" onchange="onChartTargetCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isAllTargetChecked}> <span style="flex:1;">全被使用者</span>
    </label>`;
    
    Array.from(uniqueTargets).sort().forEach(u => {
        let isChecked = currentSelectedTargets.includes(u) ? 'checked' : '';
        targetOptionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
            <input type="checkbox" class="chart-target-checkbox" value="${u}" onchange="onChartTargetCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isChecked}> <span style="flex:1;">${u}</span>
        </label>`;
    });

    const targetOptsContainer = document.getElementById('chartTargetSelectOptions');
    if (targetOptsContainer) {
        targetOptsContainer.innerHTML = targetOptionsHtml;
        window.updateChartTargetSelectLabel();
    }

    let currentSelectedCompareUsers = [];
    if (document.querySelectorAll('.compare-user-checkbox').length > 0) {
        currentSelectedCompareUsers = window.getSelectedCompareUsers();
    } else {
        currentSelectedCompareUsers = ['總和 (不區分)'];
    }

    let compareOptionsHtml = '';
    let isAllCompChecked = currentSelectedCompareUsers.includes('總和 (不區分)') ? 'checked' : '';
    compareOptionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
        <input type="checkbox" class="compare-user-checkbox" value="總和 (不區分)" onchange="onCompareUserCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isAllCompChecked}> <span style="flex:1;">總和 (不區分)</span>
    </label>`;
    
    Array.from(uniqueTargets).sort().forEach(u => {
        let isChecked = currentSelectedCompareUsers.includes(u) ? 'checked' : '';
        compareOptionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
            <input type="checkbox" class="compare-user-checkbox" value="${u}" onchange="onCompareUserCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isChecked}> <span style="flex:1;">${u}</span>
        </label>`;
    });

    const compareOptsContainer = document.getElementById('compareUserSelectOptions');
    if (compareOptsContainer) {
        compareOptsContainer.innerHTML = compareOptionsHtml;
        window.updateCompareUserSelectLabel();
    }

    let currentSelectedProjects = [];
    if (document.querySelectorAll('.project-checkbox').length > 0) {
        currentSelectedProjects = window.getSelectedProjects();
    } else {
        currentSelectedProjects = ['全專案'];
    }

    let uniqueProjects = new Set();
    validExpenseData.forEach(e => { if(e.project) uniqueProjects.add(e.project); });
    
    let optionsHtml = '';
    let isAllChecked = currentSelectedProjects.includes('全專案') ? 'checked' : '';
    optionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
        <input type="checkbox" class="project-checkbox" value="全專案" onchange="onProjectCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isAllChecked}> <span style="flex:1;">全專案</span>
    </label>`;
    
    let isNoneChecked = currentSelectedProjects.includes('無專案') ? 'checked' : '';
    optionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
        <input type="checkbox" class="project-checkbox" value="無專案" onchange="onProjectCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isNoneChecked}> <span style="flex:1;">無專案</span>
    </label>`;
    
    Array.from(uniqueProjects).sort().forEach(p => {
        let isChecked = currentSelectedProjects.includes(p) ? 'checked' : '';
        optionsHtml += `<label style="display:flex; align-items:center; padding: 8px 10px; cursor:pointer; border-bottom: 1px solid #eee; font-size: 14px;">
            <input type="checkbox" class="project-checkbox" value="${p}" onchange="onProjectCheckboxChange(this)" style="width:16px; height:16px; margin-right:8px; cursor:pointer;" ${isChecked}> <span style="flex:1;">${p}</span>
        </label>`;
    });

    const optsContainer = document.getElementById('projectSelectOptions');
    if (optsContainer) {
        optsContainer.innerHTML = optionsHtml;
        window.updateProjectSelectLabel();
    }

    let uniqueYears = new Set();
    validExpenseData.forEach(e => {
        if(e.date) { let parts = String(e.date).split('-'); if(parts.length > 0) uniqueYears.add(parts[0]); }
    });
    if(!isFinanceLedger())uniqueYears.add(String(new Date().getFullYear()));
    let yearsArray = Array.from(uniqueYears).sort((a,b) => b - a); 
    const currentSelectedYear = ys.value;

    if(yearsArray.length === 0) ys.innerHTML = `<option value="">無資料</option>`;
    else {
        ys.innerHTML = yearsArray.map(y => `<option value="${y}">${y}年</option>`).join('');
        if (yearsArray.includes(currentSelectedYear)) ys.value = currentSelectedYear; else ys.value = yearsArray[0];
    }
    updateChartMonthDropdown();
}

function updateChartMonthDropdown() {
    const ys = document.getElementById('chartYearSelect');
    const ms = document.getElementById('chartMonthSelect');
    if(!ys || !ms) return;

    const selectedYear = ys.value;
    let uniqueMonths = new Set();
    validExpenseData.forEach(e => {
        if(e.date && String(e.date).startsWith(selectedYear + '-')) {
            let parts = String(e.date).split('-');
            if(parts.length > 1) uniqueMonths.add(parseInt(parts[1], 10));
        }
    });

    if(!isFinanceLedger())for(let m=1;m<=12;m++)uniqueMonths.add(m);
    let monthsArray = Array.from(uniqueMonths).sort((a,b) => b - a); 
    const currentSelectedMonth = parseInt(ms.value, 10);

    if(monthsArray.length === 0) ms.innerHTML = `<option value="">無資料</option>`;
    else {
        ms.innerHTML = monthsArray.map(m => `<option value="${m}">${m}月</option>`).join('');
        if (monthsArray.includes(currentSelectedMonth)) ms.value = currentSelectedMonth; else ms.value = !isFinanceLedger() && selectedYear==String(new Date().getFullYear())?new Date().getMonth()+1:monthsArray[0]; 
    }
}

// ==========================================
// 畫面渲染函數
// ==========================================
function renderCalendar() {
    if(isStockLedger())return;
    const grid = document.getElementById('calendarGrid');
    if(!grid) return;
    grid.innerHTML = '';
    
    const calY = document.getElementById('calYearSelect');
    const calM = document.getElementById('calMonthSelect');
    if(calY) calY.value = currentCalDate.getFullYear();
    if(calM) calM.value = currentCalDate.getMonth() + 1;

    ['日','一','二','三','四','五','六'].forEach(day => {
        let el = document.createElement('div'); 
        el.innerText = day; el.style.fontWeight = 'bold'; el.style.padding = '5px 0'; el.style.color = '#666';
        grid.appendChild(el);
    });
    
    let firstDay = new Date(currentCalDate.getFullYear(), currentCalDate.getMonth(), 1).getDay();
    let daysInMonth = new Date(currentCalDate.getFullYear(), currentCalDate.getMonth() + 1, 0).getDate();
    
    for(let i=0; i<firstDay; i++) grid.appendChild(document.createElement('div'));
    
    const realTodayStr = formatDate(new Date());
    let recordDates = new Set(validExpenseData.map(e => e.date));

    for(let i=1; i<=daysInMonth; i++) {
        let cellDate = new Date(currentCalDate.getFullYear(), currentCalDate.getMonth(), i);
        let cellDateStr = formatDate(cellDate);
        let el = document.createElement('div'); 
        el.className = 'cal-day'; 
        
        el.innerHTML = `<span>${i}</span>`;
        if (recordDates.has(cellDateStr)) {
            el.innerHTML += `<div class="cal-dot"></div>`;
        }
        
        if(cellDateStr === realTodayStr) el.classList.add('today');
        if(cellDateStr === selectedDateStr) el.classList.add('selected');
        
        el.onclick = () => {
            selectedDateStr = cellDateStr;
            renderCalendar(); 
            window.renderDailyList(); 
        };
        grid.appendChild(el);
    }
}

window.toggleGroupView = function() {
    isGroupedView = !isGroupedView;
    const btn = document.getElementById('toggleGroupBtn');
    if (isGroupedView) {
        btn.innerText = '取消';
        btn.style.background = '#ffe0b2';
        btn.style.color = '#e65100';
        btn.style.borderColor = '#ffcc80';
    } else {
        btn.innerText = '合併';
        btn.style.background = '#e3f2fd';
        btn.style.color = '#1565c0';
        btn.style.borderColor = '#bbdefb';
    }
    window.renderDailyList();
};

window.toggleUserTotal = function(username, isChecked) {
    let activeUsers = (Array.isArray(safeLocalGetJson('activeUsersForTotal', [])) ? safeLocalGetJson('activeUsersForTotal', []) : []);
    if (isChecked && !activeUsers.includes(username)) {
        activeUsers.push(username);
    } else if (!isChecked) {
        activeUsers = activeUsers.filter(u => u !== username);
    }
    localStorage.setItem('activeUsersForTotal', JSON.stringify(activeUsers));
    window.renderManageLists();
};

window.renderManageLists = function() {
    const globalSel = document.getElementById('globalLedgerSelect');
    if (globalSel) {
        const currentVal = globalSel.value;
        globalSel.innerHTML = '';
        if (appData['帳本'].length === 0) {
            globalSel.innerHTML = `<option value="日常帳本">日常帳本</option>`;
        } else {
            appData['帳本'].forEach(ledger => {
                const opt = document.createElement('option');
                opt.value = ledger.name;
                opt.textContent = ledgerDisplayName(ledger.name);
                globalSel.appendChild(opt);
            });
            if (currentVal && appData['帳本'].find(l => l.name === currentVal)) {
                globalSel.value = currentVal;
            } else {
                globalSel.value = appData['帳本'][0].name;
            }
        }
    }

    renderSimpleList('ledgerList', '帳本', '📓');
    renderSimpleList('projectList', '專案', '★'); 
    
    const userContainer = document.getElementById('userList');
    if(userContainer){
      userContainer.replaceChildren();
      for(const item of appData['使用者']){
        const li=document.createElement('li');li.className='cat-item';
        const header=document.createElement('div');header.className='item-header';
        const name=document.createElement('div');name.className='item-content';name.textContent=item.name;
        const actions=document.createElement('div');actions.className='item-actions';
        const edit=document.createElement('button');edit.className='icon-btn-gray';edit.textContent='✎';edit.setAttribute('aria-label','編輯使用者');edit.onclick=()=>openManageModal('edit','使用者',item.id,item.name,'','',item.color||'#1976d2');
        const del=document.createElement('button');del.className='icon-btn-red';del.textContent='✕';del.setAttribute('aria-label','刪除使用者');del.onclick=()=>deleteItem('使用者',item.id);
        actions.append(edit,del);header.append(name,actions);li.append(header);userContainer.append(li);
      }
    }

    const catContainer = document.getElementById('categoryList');
    if (catContainer) {
        catContainer.innerHTML = '';
        appData['大分類'].forEach(mainCat => {
            const liMain = document.createElement('li');
            liMain.className = 'cat-item';
            const icon = mainCat.icon || '📁';
            liMain.innerHTML = `
                <div class="item-header" style="background:#fafafa; border-radius:8px; padding:10px;">
                    <div class="item-icon" style="background:transparent;"><span class="cat-emoji">${icon}</span></div>
                    <div class="item-content">${mainCat.name}</div>
                    <div class="item-actions">
                        <button class="add-sub-btn" onclick="openManageModal('add', '小分類', null, '', '${mainCat.name}')">+小分類</button>
                        <button class="icon-btn-gray" onclick="openManageModal('edit', '大分類', '${mainCat.id}', '${mainCat.name}', '', '${icon}')">✎</button>
                        <button class="icon-btn-red" onclick="deleteItem('大分類', '${mainCat.id}')">✕</button>
                    </div>
                </div>`;
            catContainer.appendChild(liMain);

            const subs = appData['小分類'].filter(sub => sub.parentName === mainCat.name);
            subs.forEach(sub => {
                const subIcon = sub.icon || icon;
                const liSub = document.createElement('li');
                liSub.className = 'cat-item';
                liSub.style.borderBottom = "none";
                liSub.innerHTML = `
                    <div class="item-header" style="padding-left: 40px; margin-bottom: 0;">
                        <div class="item-icon" style="background:transparent;"><span class="cat-emoji" style="transform:scale(0.85);">${subIcon}</span></div>
                        <div class="item-content">${sub.name}</div>
                        <div class="item-actions">
                            <button class="icon-btn-gray" onclick="openManageModal('edit', '小分類', '${sub.id}', '${sub.name}', '${mainCat.name}')">✎</button>
                            <button class="icon-btn-red" onclick="deleteItem('小分類', '${sub.id}')">✕</button>
                        </div>
                    </div>`;
                catContainer.appendChild(liSub);
            });
        });
    }
    window.updateFormDropdowns(); 
};

window.renderDailyList = function() {
    if(isStockLedger())return renderStockHistory();
    const list = document.getElementById('expenseList');
    document.getElementById('dailyDetailTitle').innerText = `${selectedDateStr} 明細`;
    
    const dailyData = validExpenseData.filter(e => e.date === selectedDateStr);
    
    if (dailyData.length === 0) {
        list.innerHTML = `<div class="empty-state">本日無記帳紀錄</div>`;
        return;
    }
    
    let dailyIncome = 0;
    let dailyExpense = 0;

    let displayData = dailyData;
    if (isGroupedView) {
        let grouped = {};
        dailyData.forEach(e => {
            let key = `${e.financeId||''}_${e.type}_${e.mainCategory}_${e.subCategory}_${e.user}_${e.targetUser}_${e.project}_${e.payMethod}_${e.isRepaidBool}`;
            if (!grouped[key]) {
                grouped[key] = { ...e, amount: 0, count: 0, contents: [] };
            }
            grouped[key].amount += Number(e.amount);
            grouped[key].count += 1;
            if (e.content && e.content.trim() !== '') grouped[key].contents.push(e.content);
        });
        
        displayData = Object.values(grouped).map(g => {
            let combinedContent = g.contents.join(' / ');
            return {
                ...g,
                content: g.count > 1 
                    ? `<span style="color:#e65100; font-weight:bold;">(合併)</span> ${combinedContent}`
                    : g.content,
                isGrouped: g.count > 1
            };
        });
    }
    
    let listHTML = displayData.map(e => {
        const amt = Number(e.amount) || 0;
        
        let isPayingCreditCardBill = isCreditCardPayRecord(e);
        let isCashDeposit = isCashDepositRecord(e);
        let isCashWithdraw = isCashWithdrawRecord(e);
        let isTransfer = isTransferRecord(e); 
        let isCheckout = isCheckoutRecord(e); 
        
        if (!isPayingCreditCardBill && !isCashDeposit && !isCashWithdraw && !isTransfer && !isCheckout) {
            if(e.type === '支出') dailyExpense += amt;
            else if(e.type === '收入') dailyIncome += amt; 
        }
        
        let color = e.type === '收入' ? '#4CAF50' : '#ef5350';
        let sign = e.type === '收入' ? '+' : '-';
        if (isTransfer || isCheckout || isCashDeposit || isCashWithdraw) {
            color = amt===0?'#555':e.type==='收入'?'#16803c':'#c62828';
            sign = '';
        }

        const emoji = e.mainCategory === NON_EXPENSE_MAIN
            ? getIcon(e.subCategory, '小分類')
            : getIcon(e.mainCategory, '大分類');
        const userStyle = getUserColorStyle(e.user); 
        
        let tUsers = e.parsedTargets || [];
        let isShared = e.isShared;
        
        let targetHtml = '';
        let nonSelfTargets = tUsers.filter(tu => tu !== e.user);
        if (nonSelfTargets.length > 0) {
            targetHtml = `<span style="color:#aaa; font-size:10px; margin:0 2px;">▶</span>` +
                         nonSelfTargets.map(tu => `<span class="detail-user-tag" style="${getUserColorStyle(tu)}">${tu}</span>`).join('<span style="margin:0 2px;"></span>');
        }

        let projectHtml = e.project ? `<span class="detail-project-tag">★ ${e.project}</span>` : '';
        
        let payBadge = '';
        if (isTransfer) {
            payBadge = `<span class="detail-project-tag" style="background:#f3e5f5; color:#7b1fa2; border-color:#e1bee7;">🔄 內部轉帳</span>`;
        } else if (isCashDeposit) {
            payBadge = `<span class="detail-project-tag" style="background:#e8f5e9; color:#2e7d32; border-color:#c8e6c9;">💵 ➔ 🏦 現金存入</span>`;
        } else if (isCashWithdraw) {
            payBadge = `<span class="detail-project-tag" style="background:#fff3e0; color:#e65100; border-color:#ffe0b2;">🏦 ➔ 💵 現金轉出</span>`;
        } else if (isCheckout) {
            payBadge = `<span class="detail-project-tag" style="background:#e0f7fa; color:#006064; border-color:#b2ebf2;">📝 系統結帳</span>`;
        } else {
            if (e.payMethod === '信用卡') {
                payBadge = `<span class="detail-project-tag" style="background:#e3f2fd; color:#1565c0; border-color:#bbdefb;">💳 信用卡</span>`;
            } else if (e.payMethod === '銀行') {
                payBadge = `<span class="detail-project-tag" style="background:#e8f5e9; color:#2e7d32; border-color:#c8e6c9;">🏦 銀行</span>`;
            } else {
                payBadge = `<span class="detail-project-tag" style="background:#fff3e0; color:#e65100; border-color:#ffe0b2;">💵 現金</span>`;
            }
        }

        // 🌟 勾選框還款按鈕處理 (整合在第一行標籤列)
        let repayBadge = '';
        if (isShared && !isTransfer && !isCheckout && !isCashDeposit && !isCashWithdraw) {
            let isRepaid = e.isRepaidBool;
            let statusText = isRepaid ? '已還' : '未還';
            let statusColor = isRepaid ? '#4CAF50' : '#ef5350';
            
            if (e.isGrouped) {
                repayBadge = `<span style="color:#999; font-size:13.5px; font-weight:bold; margin-left:6px;">[${statusText}]</span>`;
            } else {
                repayBadge = `
                <label style="display:inline-flex; align-items:center; gap:4px; cursor:pointer; margin:0 0 0 6px;">
                    <input type="checkbox" style="width:14px; height:14px; margin:0; cursor:pointer;" ${isRepaid ? 'checked' : ''} onchange="toggleRepayStatus('${e.id}', ${isRepaid})">
                    <span style="color:${statusColor}; font-weight:bold; font-size:13.5px;">${statusText}</span>
                </label>`;
            }
        }

        // 🌟 備註純文字靠左對齊，無圖示無外框
        let contentHtml = '';
        if (e.content) {
            contentHtml = `<div style="margin-top:6px; font-size:13.5px; color:#333; line-height:1.4;">${e.content}</div>`;
        }

        let actionsHtml = '';
        if (e.isGrouped) {
            actionsHtml = `<span style="font-size:12px; color:#999; margin-right:5px; font-weight:bold;">取消合併以編輯</span>`;
        } else {
            actionsHtml = `
                <button class="icon-btn-gray" style="font-size:13px; background:#f5f5f5; padding:4px 8px; border-radius:4px;" onclick="editExpense('${e.id}')">✎</button>
                <button class="icon-btn-red" style="font-size:13px; background:#ffebee; padding:4px 8px; border-radius:4px;" onclick="deleteExpense('${e.id}')">✕</button>
            `;
        }

        return `
        <div style="padding:12px 0; border-bottom:1px solid #f0f0f0;">
            <div style="display:flex; justify-content:space-between; align-items:flex-start;">
                <div style="flex:1;">
                    <div style="display:flex; align-items:center; flex-wrap:wrap; gap:5px;">
                        <span class="cat-emoji">${emoji}</span>
                        <span class="detail-tag">${e.subCategory}</span>
                        ${payBadge}
                        ${projectHtml}
                        <span class="detail-user-tag" style="${userStyle}">${e.user}</span>
                        ${targetHtml}
                        ${repayBadge}
                    </div>
                    ${contentHtml}
                </div>
                <div style="text-align:right; min-width:70px;">
                    <div style="color:${color}; font-weight:bold; font-size:16px; margin-bottom:4px;">${sign}$${amt.toLocaleString()}</div>
                    <div style="display:flex; gap:8px; justify-content:flex-end; align-items:center;">
                        ${actionsHtml}
                    </div>
                </div>
            </div>
        </div>`;
    }).join('');
    
    let netAmount = dailyIncome - dailyExpense;
    let netColor = netAmount===0?'#555':netAmount > 0 ? '#16803c' : '#c62828';
    let netBg = netAmount >= 0 ? '#e8f5e9' : '#ffebee';
    let netSign = netAmount >= 0 ? '' : '-';

    const summaryHTML = `
        <div style="background:${netBg}; padding:10px; border-radius:6px; margin-bottom:10px; display:flex; justify-content:space-between; align-items:center; font-weight:bold; color:${netColor};">
            <span>本日淨收支</span>
            <span style="font-size:18px;">${netSign}$${Math.abs(netAmount).toLocaleString()}</span>
        </div>`;
    list.innerHTML = summaryHTML + listHTML;
};

window.renderExceptionList = function() {
    const list = document.getElementById('exceptionList');
    if(!list) return;
    
    if (exceptionExpenseData.length === 0) {
        list.innerHTML = `<div class="empty-state">太棒了！目前無任何異常資料</div>`;
        return;
    }
    
    list.innerHTML = exceptionExpenseData.map(e => {
        const userStyle = getUserColorStyle(e.user);
        
        let tUsers = e.parsedTargets || [];
        let targetHtml = '';
        let nonSelfTargets = tUsers.filter(tu => tu !== e.user);
        if (nonSelfTargets.length > 0) {
            targetHtml = `<span style="color:#aaa; font-size:10px; margin:0 2px;">▶</span>` +
                         nonSelfTargets.map(tu => `<span class="detail-user-tag" style="${getUserColorStyle(tu)}">${tu}</span>`).join('<span style="margin:0 2px;"></span>');
        }

        return `
        <div style="padding:15px 0; border-bottom:1px solid #f0f0f0;">
            <div style="display:flex; justify-content:space-between; margin-bottom:5px;">
                <div style="font-weight:bold; font-size:15px; text-decoration: line-through; color:#999;">${e.subCategory}</div>
                <div style="color:${e.type === '收入' ? '#4CAF50' : '#ef5350'}; font-weight:bold;">$${Number(e.amount).toLocaleString()}</div>
            </div>
            <div style="font-size:12px; color:#888; margin-bottom:8px; display:flex; align-items:center; gap:6px;">
                <span style="background:#ffebee; color:#c62828; padding:2px 6px; border-radius:4px; font-weight:bold;">⚠️ ${e.exceptionReason}</span>
                <span>${window.formatSlashDate(e.date)}</span>
                <span class="detail-user-tag" style="${userStyle}">${e.user}</span>
                ${targetHtml}
            </div>
            <div style="display:flex; gap:8px; justify-content:flex-end;">
                <button class="icon-btn-gray" style="font-size:13px; background:#f5f5f5; padding:6px 12px; border-radius:4px; font-weight:bold;" onclick="editExpense('${e.id}')">編輯</button>
                <button class="icon-btn-red" style="font-size:13px; background:#ffebee; padding:6px 12px; border-radius:4px; font-weight:bold;" onclick="deleteExpense('${e.id}')">刪除</button>
            </div>
        </div>`;
    }).join('');
};

window.renderChart = function() {
    const container = document.getElementById('customChartBars');
    const inOutSel = document.getElementById('chartInOutSelect');
    const timeSel = document.getElementById('chartTimeSelect');
    const ysEl = document.getElementById('chartYearSelect');
    const msEl = document.getElementById('chartMonthSelect');
    const userSel = document.getElementById('chartUserSelect');
    
    if(!container || !inOutSel) return;
    const note = document.getElementById('budgetCycleText');
    if (mergedBudgetActive()) { renderBudgetChart(); return; }
    if (note) {
        note.hidden = isFinanceLedger() || inOutSel.value !== '支出';
        note.textContent = '收支比例';
    }

    const currentChartInOut = inOutSel.value;
    const currentChartTime = timeSel.value;
    const ys = ysEl ? ysEl.value : '';
    const ms = msEl ? msEl.value : '';
    const selectedUser = userSel ? userSel.value : '全付款人';
    
    const selectedProjects = window.getSelectedProjects();
    const selectedTargets = window.getSelectedChartTargets();
    
    let filtered = validExpenseData;
    
    const showCheckout = document.getElementById('chartShowCheckout') ? document.getElementById('chartShowCheckout').checked : false;
    if (!showCheckout) {
        filtered = filtered.filter(e => e.mainCategory!==NON_EXPENSE_MAIN && !isCheckoutRecord(e));
    }

    const showTransfer = document.getElementById('chartShowTransfer') ? document.getElementById('chartShowTransfer').checked : false;
    if (!showTransfer) {
        filtered = filtered.filter(e => !isTransferRecord(e));
        filtered = filtered.filter(e => !isCreditCardPayRecord(e));
        filtered = filtered.filter(e => !isCashDepositRecord(e));
        filtered = filtered.filter(e => !isCashWithdrawRecord(e));
    }

    const isChartUnrepaid = document.getElementById('chartShowUnrepaid') ? document.getElementById('chartShowUnrepaid').checked : false;
    if (isChartUnrepaid) {
        filtered = filtered.filter(e => {
            return e.isShared && !e.isRepaidBool;
        });
    }

    if (currentChartInOut === '支出') filtered = filtered.filter(e => e.type === '支出');
    else if (currentChartInOut === '收入') filtered = filtered.filter(e => e.type === '收入');

    if (selectedUser && selectedUser !== '全付款人') {
        filtered = filtered.filter(e => String(e.user).trim() === String(selectedUser).trim());
    }
    
    if (selectedTargets.length > 0 && !selectedTargets.includes('全被使用者')) {
        filtered = filtered.filter(e => {
            let tUsers = e.parsedTargets || [];
            return tUsers.some(tu => selectedTargets.includes(tu));
        });
    }
    
    if (selectedProjects.length > 0 && !selectedProjects.includes('全專案')) {
        filtered = filtered.filter(e => {
            let p = String(e.project || '').trim();
            if (selectedProjects.includes('無專案') && p === '') return true;
            return selectedProjects.includes(p);
        });
    }

    filtered = filtered.filter(e => {
        if(!e.date) return false; 
        
        if (currentChartTime === '自訂區間') {
            const sDate = document.getElementById('chartStartDate').value;
            const eDate = document.getElementById('chartEndDate').value;
            if(sDate && e.date < sDate) return false;
            if(eDate && e.date > eDate) return false;
            return true;
        }

        let parts = e.date.split('-');
        if (parts.length < 2) return false;
        let y = parts[0], m = parseInt(parts[1], 10);
        
        if (currentChartTime === '本月' || currentChartTime === '曆月') return y == ys && m == ms;
        else if (currentChartTime === '當年') return y == ys;
        return true; 
    });

    let groupMap = {};
    let totalIncome = 0;
    let totalExpense = 0;

    filtered.forEach(e => {
        let mainKey = e.mainCategory || '未分類';
        let subKey = e.subCategory || '未分類';
        
        let amt = Number(e.amount) || 0;
        let tUsers = e.parsedTargets || [];
        let splitAmt = amt / Math.max(tUsers.length, 1);
        let effectiveAmt = amt;

        if (selectedTargets.length > 0 && !selectedTargets.includes('全被使用者')) {
            effectiveAmt = 0;
            let matchedTargets = tUsers.filter(tu => selectedTargets.includes(tu));
            matchedTargets.forEach(tu => {
                if (tu === '共用') {
                    effectiveAmt += amt / 2; // 共用的金額強制除以2算入
                } else {
                    effectiveAmt += splitAmt;
                }
            });
        }
        
        if (!groupMap[mainKey]) groupMap[mainKey] = { total: 0, subs: {} };

        const isNonExpenseFlow = e.mainCategory===NON_EXPENSE_MAIN || isTransferRecord(e) || isCheckoutRecord(e) || isCreditCardPayRecord(e) || isCashDepositRecord(e) || isCashWithdrawRecord(e);

        if (e.type === '支出') {
            if (!isNonExpenseFlow) totalExpense += effectiveAmt;
            if (currentChartInOut === '支出' || currentChartInOut === '總收支') {
                let val = (currentChartInOut === '總收支') ? -effectiveAmt : effectiveAmt;
                groupMap[mainKey].total += val;
                groupMap[mainKey].subs[subKey] = (groupMap[mainKey].subs[subKey] || 0) + val;
            }
        } else {
            if (!isNonExpenseFlow) totalIncome += effectiveAmt;
            if (currentChartInOut === '收入' || currentChartInOut === '總收支') {
                groupMap[mainKey].total += effectiveAmt;
                groupMap[mainKey].subs[subKey] = (groupMap[mainKey].subs[subKey] || 0) + effectiveAmt;
            }
        }
    });

    const summaryBox = document.querySelector('.chart-summary-box');
    const summaryEl = document.getElementById('chartSummaryText');
    
    let prefixArr = [];
    if (selectedProjects.length > 0 && !selectedProjects.includes('全專案')) {
        prefixArr.push(`【${selectedProjects.join(' + ')}】`);
    }
    if (selectedUser !== '全付款人') prefixArr.push(`[${selectedUser}]`);
    let prefixStr = prefixArr.length > 0 ? prefixArr.join('') + ' ' : '';

    let labelPrefix = isChartUnrepaid ? "未還" : "總";

    if (currentChartInOut === '支出') {
        summaryEl.innerText = `${prefixStr}${labelPrefix}支出: $${totalExpense.toLocaleString()}`;
        summaryBox.style.background = '#ffebee'; summaryBox.style.borderColor = '#ffcdd2'; summaryEl.style.color = '#ef5350';
    } else if (currentChartInOut === '收入') {
        summaryEl.innerText = `${prefixStr}${labelPrefix}收入: $${totalIncome.toLocaleString()}`;
        summaryBox.style.background = '#e8f5e9'; summaryBox.style.borderColor = '#c8e6c9'; summaryEl.style.color = '#4CAF50';
    } else {
        let net = totalIncome - totalExpense;
        let sign = net >= 0 ? '' : '-';
        summaryEl.innerText = `${prefixStr}淨收支: ${sign}$${Math.abs(net).toLocaleString()}`;
        summaryBox.style.background = '#e3f2fd'; summaryBox.style.borderColor = '#bbdefb'; summaryEl.style.color = net >= 0 ? '#4CAF50' : '#ef5350';
    }

    let mainKeys = Object.keys(groupMap).sort((a, b) => Math.abs(groupMap[b].total) - Math.abs(groupMap[a].total));

    if(mainKeys.length === 0) {
        container.innerHTML = '<div style="text-align:center; padding: 30px; color:#999; font-weight:bold;">這個時段沒有資料</div>';
        return;
    }

    const maxVal = Math.max(...mainKeys.map(k => Math.abs(groupMap[k].total)), 1);
    
    container.innerHTML = mainKeys.map(mainName => {
        let mainObj = groupMap[mainName];
        const percent = Math.max((Math.abs(mainObj.total) / maxVal) * 100, 5); 
        
        let barColor = '#ef5350'; 
        if (currentChartInOut === '收入') barColor = '#4CAF50'; 
        else if (currentChartInOut === '總收支') barColor = mainObj.total >= 0 ? '#4CAF50' : '#ef5350';
        
        let displayVal = mainObj.total >= 0 ? `$${mainObj.total.toLocaleString()}` : `-$${Math.abs(mainObj.total).toLocaleString()}`;
        let displayLabel = `<span class="cat-emoji" style="width:22px;height:22px;font-size:13px;">${getIcon(mainName, '大分類')}</span> ${mainName}`;

        let subKeys = Object.keys(mainObj.subs).sort((a, b) => Math.abs(mainObj.subs[b]) - Math.abs(mainObj.subs[a]));
        let subHtml = subKeys.map(subName => {
            let subVal = mainObj.subs[subName];
            let subDisplay = subVal >= 0 ? `$${subVal.toLocaleString()}` : `-$${Math.abs(subVal).toLocaleString()}`;
            return `
            <div style="display:flex; justify-content:space-between; align-items:center; padding: 6px 0; border-bottom: 1px dashed #e0e0e0; font-size:13.5px;">
                <span><span style="color:#ccc; font-size:10px; margin-right:6px;">▶</span>${subName}</span>
                <span style="font-weight:bold; color:#555;">${subDisplay}</span>
            </div>`;
        }).join('');

        return `
            <div class="custom-bar-row" style="margin-bottom:24px;">
                <div class="bar-labels" style="align-items:center; cursor:pointer;" onclick="openChartDetail('${mainName}')">
                    <div style="display:flex; align-items:center;">${displayLabel}</div>
                    <span class="bar-value" style="color:${barColor};">${displayVal} <span style="font-size:12px; color:#999;">▶</span></span>
                </div>
                <div class="bar-track" style="margin-bottom:8px;"><div class="bar-fill" style="width: ${percent}%; background:${barColor};"></div></div>
                <div style="padding-left:35px; margin-top:5px;">
                    ${subHtml}
                </div>
            </div>`;
    }).join('');
};

let chartDetailSource = "original";
window.openChartDetail = function(label, source = "original") {
    currentChartDetailLabel = label;
    chartDetailSource = source;
    const budgetDetailActive = source === "budget" && mergedBudgetActive();
    const budgetDetailContext = budgetDetailActive ? budgetRows() : null;
    const currentChartInOut = document.getElementById('chartInOutSelect').value;
    const currentChartTime = document.getElementById('chartTimeSelect').value;
    const ys = document.getElementById('chartYearSelect').value;
    const ms = document.getElementById('chartMonthSelect').value;
    const selectedUser = document.getElementById('chartUserSelect').value;
    
    const selectedProjects = window.getSelectedProjects();
    const selectedTargets = window.getSelectedChartTargets();
    
    let filtered = validExpenseData;
    
    const showCheckout = document.getElementById('chartShowCheckout') ? document.getElementById('chartShowCheckout').checked : false;
    if (!showCheckout) {
        filtered = filtered.filter(e => e.mainCategory!==NON_EXPENSE_MAIN && !isCheckoutRecord(e));
    }

    const showTransfer = document.getElementById('chartShowTransfer') ? document.getElementById('chartShowTransfer').checked : false;
    if (!showTransfer) {
        filtered = filtered.filter(e => !isTransferRecord(e));
        filtered = filtered.filter(e => !isCreditCardPayRecord(e));
        filtered = filtered.filter(e => !isCashDepositRecord(e));
        filtered = filtered.filter(e => !isCashWithdrawRecord(e));
    }

    const isDetailUnrepaid = document.getElementById('chartShowUnrepaid') ? document.getElementById('chartShowUnrepaid').checked : false;
    if (isDetailUnrepaid) {
        filtered = filtered.filter(e => {
            return e.isShared && !e.isRepaidBool;
        });
    }

    if (currentChartInOut === '支出') filtered = filtered.filter(e => e.type === '支出');
    else if (currentChartInOut === '收入') filtered = filtered.filter(e => e.type === '收入');

    if (selectedUser && selectedUser !== '全付款人') {
        filtered = filtered.filter(e => String(e.user).trim() === String(selectedUser).trim());
    }
    
    if (selectedTargets.length > 0 && !selectedTargets.includes('全被使用者')) {
        filtered = filtered.filter(e => {
            let tUsers = e.parsedTargets || [];
            return tUsers.some(tu => selectedTargets.includes(tu));
        });
    }
    
    if (selectedProjects.length > 0 && !selectedProjects.includes('全專案')) {
        filtered = filtered.filter(e => {
            let p = String(e.project || '').trim();
            if (selectedProjects.includes('無專案') && p === '') return true;
            return selectedProjects.includes(p);
        });
    }

    filtered = filtered.filter(e => {
        if(!e.date) return false; 
        
        if (currentChartTime === '自訂區間') {
            const sDate = document.getElementById('chartStartDate').value;
            const eDate = document.getElementById('chartEndDate').value;
            if(sDate && e.date < sDate) return false;
            if(eDate && e.date > eDate) return false;
            return true;
        }

        let parts = e.date.split('-');
        if(parts.length < 2) return false;
        let y = parts[0], m = parseInt(parts[1], 10);
        
        if (currentChartTime === '本月' || currentChartTime === '曆月') return y == ys && m == ms;
        else if (currentChartTime === '當年') return y == ys;
        return true; 
    });

    filtered = budgetDetailActive ? validExpenseData.filter(e => mappedCategory(e) === label && budgetExpenseAmount(e,budgetDetailContext.groups,budgetDetailContext.config,budgetDetailContext.month) !== 0) : filtered.filter(e => (e.mainCategory || '未分類') === label);

    let headerIcon = `<span class="cat-emoji">${getIcon(label, '大分類')}</span>`;
    document.getElementById('pageChartDetailTitle').innerHTML = `${headerIcon} ${label} - 明細`;
    
    const listEl = document.getElementById('pageChartDetailList');

    if(filtered.length === 0) {
        listEl.innerHTML = '<div class="empty-state">無明細資料</div>';
    } else {
        listEl.innerHTML = filtered.map(e => {
            const color = e.type === '收入' ? '#4CAF50' : '#ef5350';
            const sign = e.type === '收入' ? '+' : '-';
            const userStyle = getUserColorStyle(e.user);
            
            let tUsers = e.parsedTargets || [];
            let isShared = e.isShared;

            let targetHtml = '';
            let nonSelfTargets = tUsers.filter(tu => tu !== e.user);
            if (nonSelfTargets.length > 0) {
                targetHtml = `<span style="color:#aaa; font-size:10px; margin:0 2px;">▶</span>` +
                             nonSelfTargets.map(tu => `<span class="detail-user-tag" style="${getUserColorStyle(tu)}">${tu}</span>`).join('<span style="margin:0 2px;"></span>');
            }
            
            let projectHtml = e.project ? `<span class="detail-project-tag">★ ${e.project}</span>` : '';

            let splitAmt = Number(e.amount) / Math.max(tUsers.length, 1);
            let displayAmt = Number(e.amount);

            if (selectedTargets.length > 0 && !selectedTargets.includes('全被使用者')) {
                displayAmt = 0;
                let matchedTargets = tUsers.filter(tu => selectedTargets.includes(tu));
                matchedTargets.forEach(tu => {
                    if (tu === '共用') {
                        displayAmt += Number(e.amount) / 2;
                    } else {
                        displayAmt += splitAmt;
                    }
                });
            }

            if (budgetDetailActive) displayAmt = budgetExpenseAmount(e,budgetDetailContext.groups,budgetDetailContext.config,budgetDetailContext.month);

            // 🌟 統計明細中的還款勾選框 (整合在第一行標籤列)
            let repayBadge = '';
            if (isShared && !isTransferRecord(e) && !isCheckoutRecord(e) && !isCashDepositRecord(e) && !isCashWithdrawRecord(e)) {
                let isRepaid = e.isRepaidBool;
                let statusText = isRepaid ? '已還' : '未還';
                let statusColor = isRepaid ? '#4CAF50' : '#ef5350';
                
                repayBadge = `
                <label style="display:inline-flex; align-items:center; gap:4px; cursor:pointer; margin:0 0 0 6px;">
                    <input type="checkbox" style="width:14px; height:14px; margin:0; cursor:pointer;" ${isRepaid ? 'checked' : ''} onchange="toggleRepayStatus('${e.id}', ${isRepaid})">
                    <span style="color:${statusColor}; font-weight:bold; font-size:13.5px;">${statusText}</span>
                </label>`;
            }

            // 🌟 備註純文字靠左對齊，無圖示無外框
            let contentHtml = '';
            if (e.content) {
                contentHtml = `<div style="margin-top:6px; font-size:13.5px; color:#333; line-height:1.4;">${e.content}</div>`;
            }

            return `
            <div style="padding:12px 0; border-bottom:1px solid #f0f0f0;">
                <div style="display:flex; justify-content:space-between; align-items:flex-start;">
                    <div style="flex:1;">
                        <div style="display:flex; align-items:center; flex-wrap:wrap; gap:5px;">
                            <span style="font-size:13px; font-weight:bold; color:#666; margin-right:5px;">${window.formatSlashDate(e.date)}</span>
                            <span class="detail-tag">${e.subCategory}</span>
                            ${projectHtml}
                            <span class="detail-user-tag" style="${userStyle}">${e.user}</span>
                            ${targetHtml}
                            ${repayBadge}
                        </div>
                        ${contentHtml}
                    </div>
                    <div style="text-align:right; min-width:70px;">
                        <div style="color:${color}; font-weight:bold; font-size:16px; margin-bottom:8px;">
                            ${sign}$${displayAmt.toLocaleString()}
                            ${displayAmt !== Number(e.amount) ? `<div style="font-size:10px; color:#999; margin-top:2px;">(總額 $${Number(e.amount).toLocaleString()})</div>` : ''}
                        </div>
                        <div style="display:flex; gap:8px; justify-content:flex-end;">
                            <button class="icon-btn-gray" style="font-size:13px; background:#f5f5f5; padding:4px 8px; border-radius:4px;" onclick="editExpense('${e.id}')">✎</button>
                            <button class="icon-btn-red" style="font-size:13px; background:#ffebee; padding:4px 8px; border-radius:4px;" onclick="deleteExpense('${e.id}')">✕</button>
                        </div>
                    </div>
                </div>
            </div>`;
        }).join('');
    }

    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.getElementById('page-chart-detail').classList.add('active');
};

// ==========================================
// 比較頁面渲染邏輯
// ==========================================
window.renderComparePage = function() {
    const baseYearStr = document.getElementById('compareBaseYear').value;
    const endYearStr = document.getElementById('compareEndYear').value;
    const month = parseInt(document.getElementById('compareMonth').value, 10);
    const summaryContainer = document.getElementById('compareSummaryArea');
    const chartContainer = document.getElementById('compareChartArea');
    
    if(!summaryContainer || !chartContainer) return;

    const selectedCompareUsers = window.getSelectedCompareUsers();
    const isTotalMode = selectedCompareUsers.includes('總和 (不區分)');

    let xLabels = [];
    let cardTitle = "";
    let datasets = [];

    let expenses = validExpenseData.filter(e => e.type === '支出' && !isCreditCardPayRecord(e)); 

    const showCheckout = document.getElementById('compareShowCheckout') ? document.getElementById('compareShowCheckout').checked : false;
    if (!showCheckout) {
        expenses = expenses.filter(e => e.mainCategory!==NON_EXPENSE_MAIN && !isCheckoutRecord(e));
    }
    
    const showTransfer = document.getElementById('compareShowTransfer') ? document.getElementById('compareShowTransfer').checked : false;
    if (!showTransfer) {
        expenses = expenses.filter(e => !isTransferRecord(e));
        expenses = expenses.filter(e => !isCreditCardPayRecord(e));
        expenses = expenses.filter(e => !isCashDepositRecord(e));
        expenses = expenses.filter(e => !isCashWithdrawRecord(e));
    }

    const isCompareUnrepaid = document.getElementById('compareShowUnrepaid') ? document.getElementById('compareShowUnrepaid').checked : false;
    if (isCompareUnrepaid) {
        expenses = expenses.filter(e => {
            return e.isShared && !e.isRepaidBool;
        });
    }

    let uniqueYears = [];
    if (compareMode === 'currentYearMonth') {
        cardTitle = `${baseYearStr}年 月份支出趨勢`;
        xLabels = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];
    } else if (compareMode === 'year') {
        let sY = Math.min(parseInt(baseYearStr), parseInt(endYearStr));
        let eY = Math.max(parseInt(baseYearStr), parseInt(endYearStr));
        cardTitle = `${sY}年 - ${eY}年 年度總支出`;
        for(let y = sY; y <= eY; y++) xLabels.push(y + "年");
    } else if (compareMode === 'month') {
        cardTitle = `歷年 ${month}月 支出比較`;
        uniqueYears = Array.from(new Set(validExpenseData.map(e => String(e.date).split('-')[0]))).sort();
        xLabels = uniqueYears.map(y => y + "年");
    }

    const now = new Date();
    const currentY = now.getFullYear();
    const currentM = now.getMonth() + 1;
    let validIndices = xLabels.map((lbl, i) => {
        if (compareMode === 'currentYearMonth') {
            let y = parseInt(baseYearStr, 10);
            let m = i + 1;
            return (y < currentY) || (y === currentY && m < currentM);
        } else if (compareMode === 'year') {
            let y = parseInt(lbl.replace('年', ''), 10);
            return y < currentY;
        } else if (compareMode === 'month') {
            let y = parseInt(lbl.replace('年', ''), 10);
            let m = month;
            return (y < currentY) || (y === currentY && m < currentM);
        }
        return true;
    });

    let userMap = {}; 
    if (isTotalMode) {
        userMap['總計支出'] = new Array(xLabels.length).fill(0);
    } else {
        selectedCompareUsers.forEach(u => userMap[u] = new Array(xLabels.length).fill(0));
    }

    expenses.forEach(e => {
        if(!e.date) return;
        
        let p = e.date.split('-');
        let y = p[0];
        let m = parseInt(p[1], 10);
        
        let index = -1;
        if (compareMode === 'currentYearMonth' && y === baseYearStr) {
            index = m - 1;
        } else if (compareMode === 'year') {
            let sY = Math.min(parseInt(baseYearStr), parseInt(endYearStr));
            let eY = Math.max(parseInt(baseYearStr), parseInt(endYearStr));
            let eYear = parseInt(y, 10);
            if(eYear >= sY && eYear <= eY) index = eYear - sY;
        } else if (compareMode === 'month' && m === month) {
            index = uniqueYears.indexOf(y);
        }

        if(index !== -1) {
            let tUsers = e.parsedTargets || [];
            if (isTotalMode) {
                userMap['總計支出'][index] += Number(e.amount);
            } else {
                let splitAmt = Number(e.amount) / Math.max(tUsers.length, 1);
                tUsers.forEach(tUser => {
                    if (userMap[tUser]) {
                        if (tUser === '共用') {
                            userMap[tUser][index] += Number(e.amount) / 2;
                        } else {
                            userMap[tUser][index] += splitAmt;
                        }
                    }
                });
            }
        }
    });

    let globalTotal = 0;
    let globalDataArr = new Array(xLabels.length).fill(0);

    for (const [key, dataArr] of Object.entries(userMap)) {
        let color = '#2196F3';
        if (!isTotalMode) {
            let userObj = appData['使用者'].find(u => u.name === key);
            color = (userObj && userObj.color) ? userObj.color : getRandomColor();
        } else {
            if (compareMode === 'currentYearMonth') color = '#ff9bbb';
            else if (compareMode === 'year') color = '#2196F3';
            else color = '#4CAF50';
        }
        datasets.push({ label: key, data: dataArr, color: color });
        
        let sum = 0;
        dataArr.forEach((val, i) => {
            sum += val;
            globalDataArr[i] += val;
        });
        globalTotal += sum;
    }

    renderSvgChart(chartContainer, xLabels, datasets);

    let globalAvgTotal = 0;
    let globalAvgCount = 0;
    globalDataArr.forEach((v, i) => {
        if (validIndices[i] && v > 0) { 
            globalAvgTotal += v;
            globalAvgCount++;
        }
    });
    if (globalAvgCount === 0 && globalTotal > 0) {
        globalDataArr.forEach((v, i) => {
            if (v > 0) {
                globalAvgTotal += v;
                globalAvgCount++;
            }
        });
    }
    let avg = globalAvgCount > 0 ? Math.round(globalAvgTotal / globalAvgCount) : 0;
    
    let labelPrefix = isCompareUnrepaid ? "未還" : "總";

    let summaryHtml = `
        <div class="compare-card" style="margin-bottom:10px;">
            <div class="compare-card-title">${cardTitle}</div>
            <div class="compare-row main">
                <span class="compare-label">圖表${labelPrefix}支出</span>
                <span class="compare-val-main">$${globalTotal.toLocaleString()}</span>
            </div>
            <div class="compare-row" style="${!isTotalMode ? 'margin-bottom: 10px; padding-bottom: 10px; border-bottom: 1px dashed #ccc;' : ''}">
                <span class="compare-sub-label">時間節點平均支出</span>
                <span class="compare-diff gray">$${avg.toLocaleString()}</span>
            </div>
    `;

    if (!isTotalMode && datasets.length > 0) {
        summaryHtml += `<div style="font-size: 13px; color: #666; font-weight: bold; margin-bottom: 8px;">各別統計：</div>`;
        datasets.forEach(ds => {
            let dsTotal = ds.data.reduce((a, b) => a + b, 0);
            
            let dsAvgTotal = 0;
            let dsAvgCount = 0;
            ds.data.forEach((v, i) => {
                if (validIndices[i] && v > 0) { 
                    dsAvgTotal += v;
                    dsAvgCount++;
                }
            });
            if (dsAvgCount === 0 && dsTotal > 0) {
                ds.data.forEach(v => {
                    if (v > 0) {
                        dsAvgTotal += v;
                        dsAvgCount++;
                    }
                });
            }
            let dsAvg = dsAvgCount > 0 ? Math.round(dsAvgTotal / dsAvgCount) : 0;
            
            summaryHtml += `
                <div style="display:flex; justify-content:space-between; align-items:center; padding: 4px 0; font-size: 13px;">
                    <span style="display:flex; align-items:center;">
                        <span style="display:inline-block; width:10px; height:10px; background:${ds.color}; border-radius:50%; margin-right:6px;"></span>
                        ${ds.label}
                    </span>
                    <span style="font-weight:bold; color:#333;">總計: $${dsTotal.toLocaleString()} <span style="color:#aaa; font-weight:normal; margin-left:4px;">(均 $${dsAvg.toLocaleString()})</span></span>
                </div>
            `;
        });
    }

    summaryHtml += `</div>`;
    summaryContainer.innerHTML = summaryHtml;
};

// SVG 圖表繪製
function renderSvgChart(container, xLabels, datasets) {
    const width = container.clientWidth || 300;
    const height = Math.max(125,container.clientHeight||240);
    const padX = 45;
    const padY = 30;
    const chartW = width - padX * 2;
    const chartH = height - padY * 2;

    let allValues = [];
    datasets.forEach(ds => allValues.push(...ds.data));
    let maxVal = Math.max(...allValues, 100);

    let svg = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}">`;

    for(let i=0; i<=4; i++) {
        let y = padY + chartH - (i/4)*chartH;
        let val = Math.round((i/4)*maxVal);
        svg += `<line x1="${padX}" y1="${y}" x2="${width-padX}" y2="${y}" stroke="#eee" />`;
        svg += `<text x="${padX-5}" y="${y+4}" font-size="10" text-anchor="end" fill="#999">${val.toLocaleString()}</text>`;
    }

    let step = Math.ceil(xLabels.length / 6);
    xLabels.forEach((lbl, i) => {
        let x = padX + (i / Math.max(1,xLabels.length - 1)) * chartW;
        if(i % step === 0 || i === xLabels.length - 1) {
            svg += `<text x="${x}" y="${height-5}" font-size="10" text-anchor="middle" fill="#999">${lbl}</text>`;
        }
    });

    datasets.forEach(ds => {
        let points = ds.data.map((val, i) => {
            let x = padX + (i / Math.max(1,xLabels.length - 1)) * chartW;
            let y = padY + chartH - (val/maxVal) * chartH;
            return `${x},${y}`;
        }).join(' ');
        
        svg += `<polyline points="${points}" fill="none" stroke="${ds.color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />`;
        
        ds.data.forEach((val, i) => {
            if(val === 0 && ds.data.length > 12) return; 
            let x = padX + (i / Math.max(1,xLabels.length - 1)) * chartW;
            let y = padY + chartH - (val/maxVal) * chartH;
            svg += `<circle cx="${x}" cy="${y}" r="4" fill="white" stroke="${ds.color}" stroke-width="2" />`;
        });
    });

    if (datasets.length > 0 && datasets[0].data.length <= 12) {
        let labelsToDraw = [];
        
        datasets.forEach(ds => {
            ds.data.forEach((val, i) => {
                if(val === 0 && ds.data.length > 12) return;
                if(!labelsToDraw[i]) labelsToDraw[i] = [];
                let x = padX + (i / Math.max(1,xLabels.length - 1)) * chartW;
                let y = padY + chartH - (val/maxVal) * chartH;
                labelsToDraw[i].push({ val: val, x: x, y: y, color: ds.color });
            });
        });

        labelsToDraw.forEach(colLabels => {
            if(!colLabels) return;
            colLabels.sort((a,b) => b.y - a.y); 
            
            for(let j = 1; j < colLabels.length; j++) {
                let prev = colLabels[j-1];
                let curr = colLabels[j];
                if((prev.y - curr.y) < 14) {
                    curr.y = prev.y - 14;
                }
            }
            
            colLabels.forEach(lbl => {
                svg += `<text x="${lbl.x}" y="${lbl.y-10}" font-size="10" text-anchor="middle" font-weight="bold" fill="${lbl.color}" style="text-shadow: 1px 1px 0 #fff, -1px -1px 0 #fff, 1px -1px 0 #fff, -1px 1px 0 #fff;">$${lbl.val.toLocaleString()}</text>`;
            });
        });
    }

    svg += `</svg>`;

    let legendHtml = '';
    if (datasets.length > 1) {
        legendHtml = '<div style="display:flex; justify-content:center; flex-wrap:wrap; gap:12px; margin-top:10px; padding:0 15px;">';
        datasets.forEach(ds => {
            legendHtml += `<div style="font-size:13px; display:flex; align-items:center; font-weight:bold; color:#555;"><span style="display:inline-block; width:12px; height:12px; background:${ds.color}; border-radius:50%; margin-right:6px;"></span>${ds.label}</div>`;
        });
        legendHtml += '</div>';
    }

    container.innerHTML = svg + legendHtml;
}

// ==========================================
// 表單操作與 Firestore 資料寫入（寫入後直接更新本機快取，不重抓整個帳本）
// ==========================================
window.quickAdd = async function(type) {
    let parentName = '';
    if (type === '小分類') {
        parentName = document.getElementById('mainCategory').value;
        if (!parentName) return alert('請先選擇左側的「大項目」！');
    }
    let displayType = type === '大分類' ? '大項目' : (type === '小分類' ? '小項目' : type);
    let newName = prompt(`請輸入新的 ${displayType} 名稱：`);
    if (!newName || newName.trim() === '') return;

    let icon = '📁';
    let color = '';
    if (type === '大分類') icon = prompt(`請為「${newName}」設定一個 Emoji 圖示：\n(例如：🍔、🚗、🎮)`, '🏷️') || '🏷️';
    else if (type === '使用者') color = getRandomColor(); 
    
    const id = Date.now().toString();
    const nowTs = getSyncTimestamp();
    const payload = { type: type, id: id, name: newName, parentName: parentName, icon: icon, color: color };
    if(isFinanceLedger() && ['大分類','小分類'].includes(type)) payload.ledgerName=currentLedgerName();
    if(currentLedgerName()==='日常帳本'&&['大分類','小分類'].includes(type)) payload.flowType=fEl('expenseForm').querySelector('[name=type]').value==='income'?'收入':'支出';

    const btn = document.getElementById('submitBtn');
    const oldText = btn.innerText;
    btn.innerText = '新增中...'; btn.disabled = true;

    try {
        await Promise.all([
            setDoc(doc(db, "manageData", id), payload),
            updateSyncMeta('manage', nowTs)
        ]);
        rawManageList.push(payload);
        if(currentLedgerName()==='日常帳本'&&['大分類','小分類'].includes(type)){const t=fEl('expenseForm').querySelector('[name=type]').value==='income'?'收入':'支出';const cfg=DEMO_FLOW_CATS[t];if(type==='大分類')cfg[newName]=cfg[newName]||[];else{cfg[parentName]=cfg[parentName]||[];if(!cfg[parentName].includes(newName))cfg[parentName].push(newName);}}
        saveCurrentCache(document.getElementById('globalLedgerSelect').value);
        processAndRenderAll();

        if (type === '使用者') { 
            document.getElementById('user').value = payload.name; 
            document.getElementById('targetUser').value = payload.name;
        }
        if (type === '大分類') { document.getElementById('mainCategory').value = payload.name; window.updateFormSubCategory(); }
        if (type === '小分類') document.getElementById('subCategory').value = payload.name;
        if (type === '專案') document.getElementById('project').value = payload.name;
    } catch(err) {
        alert("新增分類失敗：" + err.message);
    } finally {
        btn.innerText = oldText; btn.disabled = false;
    }
};

window.editExpense = function(id) {
    const linked=financeRecordForExpense(id);if(linked&&linked.action!=='cardSpend'){if(linked.dailyLinkSnapshot&&!confirm('此筆日常明細先前選擇不連動。開啟金融主交易編輯，可在確認畫面恢復連動。是否繼續？'))return;return openFinanceForm(linked.action,linked);}if(linked&&isFinanceLedger())return alert('請在日常帳本的原始消費明細編輯刷卡紀錄。');
    if(!linked&&String(id).startsWith('fin_'))return alert('連動資料尚未同步，請重新整理。');
    let exp = validExpenseData.find(e => e.id.toString() === id.toString()) || exceptionExpenseData.find(e => e.id.toString() === id.toString());
    if(!exp) return;

    document.getElementById('expenseId').value = exp.id;
    document.getElementById('expenseOperation').value = 'edit';
    document.getElementById('date').value = exp.date; 
    document.querySelector('select[name="type"]').value = exp.type === '收入' ? 'income' : 'expense';
    document.querySelector('input[name="amount"]').value = exp.amount;
    document.getElementById('payMethod').value = exp.payMethod || '現金'; 
    document.querySelector('input[name="content"]').value = exp.content || '';
    
    // 讀取是否已還款
    document.getElementById('isRepaidCheckbox').checked = (exp.isRepaidBool);

    let userSel = document.getElementById('user');
    if(exp.user&&!Array.from(userSel.options).some(o=>o.value===exp.user)&&financeOwners().includes(exp.user))userSel.add(new Option(exp.user,exp.user));
    if(appData['使用者'].find(u => u.name === exp.user)) userSel.value = exp.user;
    else userSel.value = ""; 

    let targetSel = document.getElementById('targetUser');
    let tUserStr = exp.targetUser || exp.user; 
    let firstTarget = tUserStr.split(',')[0].trim();
    if(appData['使用者'].find(u => u.name === firstTarget)) targetSel.value = firstTarget;
    else targetSel.value = ""; 

    let mainSel = document.getElementById('mainCategory');
    if(appData['大分類'].find(c => c.name === exp.mainCategory)) mainSel.value = exp.mainCategory;
    else mainSel.value = "";

    window.updateFormSubCategory();
    let subSel = document.getElementById('subCategory');
    if(appData['小分類'].find(c => c.name === exp.subCategory)) subSel.value = exp.subCategory;
    else subSel.value = "";

    let projectSel = document.getElementById('project');
    if(appData['專案'].find(p => p.name === exp.project)) projectSel.value = exp.project;
    else projectSel.value = ""; 

    document.getElementById('submitBtn').innerText = '儲存';
    window.updateFormDropdowns();
    refreshDailyCardSelect(linked?debtKey(linked):'');
    document.getElementById('addModal').style.display = 'flex';         
};

window.deleteExpense = async function(id) {
    const linked=financeRecordForExpense(id);if(linked?.action==='saveAdjust'&&!linked.reviewPending)return alert('已完成的存款校正請另建校正，不直接刪除歷史。');if(linked)return deleteFinanceRecord(linked);
    if(String(id).startsWith('fin_'))return alert('連動資料尚未同步，請重新整理。');
    if(!confirm('確定要永久刪除這筆明細嗎？')) return;

    const currentLedger = document.getElementById('globalLedgerSelect').value;
    const nowTs = getSyncTimestamp();

    // 先樂觀更新本機快取與畫面
    const backupList = [...rawExpensesList];
    rawExpensesList = rawExpensesList.filter(e => String(e.id) !== String(id));
    saveCurrentCache(currentLedger);
    processAndRenderAll();
    
    try {
        // 使用軟刪除標記，讓其他裝置也能透過增量同步自動移除這筆（只需 1 次讀取）
        await Promise.all([
            setDoc(doc(db, "expenses", String(id)), {
                id: String(id),
                ledgerName: currentLedger,
                isDeleted: true,
                updatedAt: nowTs
            }, { merge: true }),
            updateSyncMeta('expense', nowTs)
        ]);
    } catch(err) {
        alert('刪除失敗：' + err.message);
        rawExpensesList = backupList;
        saveCurrentCache(currentLedger);
        processAndRenderAll();
    }
};

document.getElementById('expenseForm').onsubmit = async function(e) {
    e.preventDefault();
    const btn = document.getElementById('submitBtn');
    btn.innerText = '處理中...'; btn.disabled = true;

    const formData = new FormData(this);
    const data = Object.fromEntries(formData.entries());
    const currentLedger = document.getElementById('globalLedgerSelect').value;
    let nowTs = getSyncTimestamp();
    
    if (!data.targetUser) data.targetUser = data.user;
    data.ledgerName = currentLedger;
    data.isRepaid = document.getElementById('isRepaidCheckbox').checked;

    const docId = data.id.toString(); 

    data.type = data.type === 'income' ? '收入' : '支出';
    data.amount = Number(data.amount) || 0;
    data.isDeleted = false;
    data.updatedAt = nowTs;

    try {
        if(!formData.get('amount')||!Number.isFinite(Number(formData.get('amount')))||!data.payMethod||!data.user||!data.targetUser||!data.mainCategory||!data.subCategory)throw Error('請填寫金額並選擇所有必填項目。');
        if(data.operation==='add'&&!registeredMoneyOwners().includes(data.user))throw Error('付款人只可選老婆或老公。');
        if(data.operation==='add'&&data.payMethod==='信用卡'&&dailyCardMode()!=='cardSpend')throw Error('信用卡付款請使用一般支出；繳信用卡請選擇銀行或現金。');
        const linked=financeRecordForExpense(docId);
        const pendingCash=exceptionExpenseData.find(e=>String(e.id)===docId&&isCashCorrection(e));
        if(pendingCash&&(fRound(data.amount)!==fRound(pendingCash.amount)||data.type!==pendingCash.type))throw Error('請依目前剩餘差額確認分類；若金額不符，先編輯相關交易，差額會自動重算。');
        if(pendingCash&&(data.user!==pendingCash.user||data.payMethod!==pendingCash.payMethod))throw Error('待校正差額須保留原付款人與帳戶；若涉及其他帳戶，請編輯相關連動紀錄。');
        if(pendingCash&&(data.payMethod==='信用卡'||data.subCategory==='貸款'||data.subCategory==='繳信用卡'||data.subCategory==='房租'))throw Error('此項涉及連動，請先在異常頁核對相關交易，或使用連動新增，再確認剩餘差額。');
        const cardMode=dailyCardMode();
        if(currentLedger==='日常帳本'&&data.operation==='add'&&data.type==='支出'&&data.mainCategory==='固定支出'&&data.subCategory==='房租'&&['現金','銀行'].includes(data.payMethod)){
          const r={id:'fin_'+docId,type:FINANCE_TYPE,ledgerName:'日常帳本',action:'rentPay',owner:'老婆',payer:'老婆',method:data.payMethod,date:data.date,amount:data.amount,memo:data.content||'',dailyTarget:'老婆',dailyProject:data.project||'',dailyRepaid:data.isRepaid,createdAt:Date.now(),updatedAt:0,isDeleted:false};validateFund(r);await commitFinanceRecord(r);alert('房租已儲存，優先扣除同帳戶預留房租。');fEl('addModal').style.display='none';return;
        }
        if(currentLedger==='日常帳本'&&data.mainCategory===NON_EXPENSE_MAIN&&['存入存款','取出存款','預留房租','解除房租預留'].includes(data.subCategory))throw Error('請使用資金專用按鈕登記，才會同步金額。');
        if(currentLedger==='日常帳本'&&(cardMode||linked?.action==='cardSpend')){
            if(!cardMode)throw Error('已連動刷卡明細須保留信用卡付款；如需改付款方式，請刪除後重新新增。');
            if(data.operation==='edit'&&!linked)throw Error('舊紀錄已包含在期初欠款中，不直接重複計入；如需修正請在貸款帳本校正欠款。');
            const key=fVal('dailyCardSelect');if(!key)throw Error('請選擇信用卡銀行，未登記請先新增信用卡。');
            const [owner,kind,name]=JSON.parse(key);
            if(!isMoneyOwner(owner)&&owner!==linked?.owner)throw Error('信用卡所有人只可選老婆或老公。');
            const card=financeTotals(financeRecords()).debts.get(key);if(!card?.openId||data.date<card.openDate)throw Error('交易日期不可早於信用卡期初日期。');
            if(!Number.isFinite(data.amount)||data.amount<=0||data.type!=='支出')throw Error('請輸入有效支出金額。');
            if(cardMode==='repay'&&!['現金','銀行'].includes(data.payMethod))throw Error('繳信用卡請選擇銀行或現金付款。');
            if(cardMode==='cardSpend'&&owner!==data.user)throw Error('請選擇付款人名下信用卡。');
            if(cardMode==='cardSpend'&&card.includeInDaily===false&&(!linked||debtKey(linked)!==key))throw Error('此信用卡僅供還款，不可新增刷卡。');
            const rec={id:docId,type:FINANCE_TYPE,ledgerName:LOAN_LEDGER,action:cardMode,owner,payer:data.user,method:data.payMethod,date:data.date,amount:data.amount,memo:data.content||'',debtKind:kind,debtName:name,createdAt:linked?.createdAt??Date.now(),isDeleted:false,updatedAt:linked?.updatedAt||0};
            if(cardMode==='cardSpend')Object.assign(rec,{dailyMain:data.mainCategory,dailySub:data.subCategory,dailyTarget:data.targetUser,dailyProject:data.project||'',dailyRepaid:data.isRepaid});
            financeEdit=linked||null;try{if(await commitFinanceRecord(rec)===false)return;}finally{financeEdit=null;}
            alert('已儲存，依確認選擇更新信用卡連動。');fEl('addModal').style.display='none';return;
        }
        if(data.operation==='edit'){
            const old=rawExpensesList.find(x=>String(x.id)===docId);
            if(!old)throw Error('原始明細已不存在，請重新同步。');
            const remote=await getDoc(doc(db,'expenses',docId));
            if(!remote.exists()||remote.data().isDeleted===true||Number(remote.data().updatedAt||0)!==Number(old.updatedAt||0))throw Error('原始明細已更新，請重新同步。');
            const shown=pendingCash||old;
            if(!await reviewChanges(shown,data,financeRecords(),financeRecords(),old,data))return;
            const check=await getDoc(doc(db,'expenses',docId));
            if(!check.exists()||check.data().isDeleted===true||Number(check.data().updatedAt||0)!==Number(old.updatedAt||0))throw Error('確認期間明細已更新，請重新同步。');
            nowTs=getSyncTimestamp();data.updatedAt=nowTs;
        }
        await Promise.all([
            setDoc(doc(db, "expenses", docId), data),
            updateSyncMeta('expense', nowTs)
        ]);

        // 直接更新本機清單與快取，0 次讀取
        const idx = rawExpensesList.findIndex(x => String(x.id) === docId);
        if (idx >= 0) rawExpensesList[idx] = data;
        else rawExpensesList.push(data);
        saveCurrentCache(currentLedger);
        processAndRenderAll();

        alert(data.operation === 'add' ? '新增成功！' : '修改成功！');
        document.getElementById('addModal').style.display = 'none';
    } catch(err) {
        alert('儲存失敗：' + err.message);
    } finally {
        btn.innerText = '儲存'; btn.disabled = false;
    }
};

window.openManageModal = function(operation, type, id = null, currentName = '', parentName = '', currentIcon = '', currentColor = '') {
    if(operation==='edit' && (isProtectedLedger(type,id)||isBuiltinStockCategory(id))) return alert('內建項目不可重新命名。');
    document.getElementById('manageOperation').value = operation;
    document.getElementById('manageType').value = type;
    document.getElementById('manageId').value = id || Date.now(); 
    document.getElementById('manageNameInput').value = currentName;
    document.getElementById('manageModalTitle').innerText = (operation === 'add' ? '新增' : '編輯') + type;
    
    const parentGroup = document.getElementById('manageParentCatGroup');
    const parentSelect = document.getElementById('manageParentCatInput');
    const iconGroup = document.getElementById('manageIconGroup');
    const iconInput = document.getElementById('manageIconInput');
    const colorGroup = document.getElementById('manageColorGroup');
    const colorInput = document.getElementById('manageColorInput');

    if (type === '大分類') {
        iconGroup.style.display = 'block';
        iconInput.value = currentIcon || '📁';
    } else {
        iconGroup.style.display = 'none';
        iconInput.value = '';
    }

    if (type === '使用者') {
        colorGroup.style.display = 'block';
        colorInput.value = currentColor || getRandomColor();
    } else {
        colorGroup.style.display = 'none';
    }

    if (type === '小分類') {
        parentGroup.style.display = 'block';
        parentSelect.innerHTML = appData['大分類'].map(i => `<option value="${i.name}">${i.name}</option>`).join('');
        if (parentName) parentSelect.value = parentName; 
    } else {
        parentGroup.style.display = 'none';
    }
    document.getElementById('manageItemModal').style.display = 'flex';
};

window.deleteItem = async function(type, id) {
    if(isProtectedLedger(type,id)||isBuiltinStockCategory(id))return alert('內建項目不可刪除。');
    if(type==='使用者'&&financeRecords().some(r=>FUND_ACTIONS.includes(r.action)&&r.owner===appData['使用者'].find(u=>String(u.id)===String(id))?.name))return alert('此使用者有資金連動紀錄，不可直接刪除。');
    if(type==='使用者'&&rawManageList.some(x=>String(x.id)===String(id)&&x.name==='股票')){
        try{const snap=await getDocs(collection(db,'expenses'));const refs=snap.docs.map(d=>d.data()).filter(e=>e.isDeleted!==true&&(e.user==='股票'||String(e.targetUser||'').split(',').map(x=>x.trim()).includes('股票')));if(refs.length)return alert(`仍有 ${refs.length} 筆明細引用股票使用者，請先完成歷史移轉。`);}catch(err){return alert('無法檢查是否仍有股票明細：'+err.message);}
    }
    if(!confirm(`確定要刪除這個${type}嗎？\n(相關明細將會被移動到「異常」分頁！)`)) return;
    const nowTs = getSyncTimestamp();
    try {
        await Promise.all([
            deleteDoc(doc(db, "manageData", id.toString())),
            updateSyncMeta('manage', nowTs)
        ]);
        rawManageList = rawManageList.filter(item => String(item.id) !== String(id));
        saveCurrentCache(document.getElementById('globalLedgerSelect').value);
        processAndRenderAll();
    } catch(err) {
        alert('刪除失敗：' + err.message);
    }
};

document.getElementById('manageItemForm').onsubmit = async function(e) {
    e.preventDefault();
    const btn = document.getElementById('manageSubmitBtn');
    btn.innerText = '儲存中...'; btn.disabled = true;

    const type = document.getElementById('manageType').value;
    const parentName = type === '小分類' ? document.getElementById('manageParentCatInput').value : "";
    const id = document.getElementById('manageId').value.toString();
    const nowTs = getSyncTimestamp();

    const payload = {
        type: type, 
        id: id,
        name: document.getElementById('manageNameInput').value, 
        parentName: parentName, 
        icon: document.getElementById('manageIconInput').value.trim(), 
        color: document.getElementById('manageColorInput').value.trim()
    };

    const prior = rawManageList.find(x=>String(x.id)===id);
    if (isProtectedLedger(type,id) || isBuiltinStockCategory(id) || (type==='帳本' && availableLedgers().some(x=>x.name===payload.name && String(x.id)!==id))) {
        alert('內建帳本不可更名，且帳本名稱不可重複。');btn.innerText='儲存';btn.disabled=false;return;
    }
    if(prior?.flowType)payload.flowType=prior.flowType;
    if(prior?.ledgerName)payload.ledgerName=prior.ledgerName;
    else if(!prior && isFinanceLedger() && ['大分類','小分類'].includes(type))payload.ledgerName=currentLedgerName();
    try {
        await Promise.all([
            setDoc(doc(db, "manageData", id), payload),
            updateSyncMeta('manage', nowTs)
        ]);
        const idx = rawManageList.findIndex(x => String(x.id) === id);
        if (idx >= 0) rawManageList[idx] = payload;
        else rawManageList.push(payload);

        saveCurrentCache(document.getElementById('globalLedgerSelect').value);
        processAndRenderAll();
        document.getElementById('manageItemModal').style.display = 'none';
    } catch(err) {
        alert('儲存失敗：' + err.message);
    } finally {
        btn.innerText = '儲存'; btn.disabled = false;
    }
};

// 🌟 管理分頁邏輯餘額計算 (真實反映付款人的現金流)
window.getUserBalance = function(userName) {
    let cash = 0;
    let bank = 0;
    let credit = 0;
    
    validExpenseData.forEach(e => {
        let amt = Number(e.amount) || 0;
        let method = e.payMethod || '現金';
        if(method === '存款') method = '銀行';
        if(e.ledgerName==='日常帳本'&&e.financeId){
            if(ALLOCATION_ACTIONS.includes(e.financeAction)){
                if(['saveDeposit','saveWithdraw'].includes(e.financeAction)&&e.user!==e.targetUser){const delta=e.financeAction==='saveDeposit'?-amt:amt;const net=(e.user===userName?delta:0)+(e.targetUser===userName?-delta:0);if(method==='現金')cash+=net;else if(method==='銀行')bank+=net;}
                return;
            }
            if(e.legacyFinanceAction){
                if(e.user===userName){const delta=e.type==='收入'?amt:-amt;
                    if(method==='現金')cash+=delta;else if(method==='銀行')bank+=delta;else if(method==='信用卡')credit+=delta;
                    if(e.type==='支出'&&e.legacySub==='繳信用卡'&&method!=='信用卡')credit+=amt;
                }
                return;
            }
            const delta=e.type==='收入'?amt:-amt;
            if(e.user===userName){if(method==='現金')cash+=delta;else if(method==='銀行')bank+=delta;}
            if(e.financeAction==='repay'&&e.debtKind==='信用卡'&&e.targetUser===userName)credit+=amt;
            return;
        }
        let isTransfer = isTransferRecord(e); 
        let isCashDeposit = isCashDepositRecord(e);
        let isCashWithdraw = isCashWithdrawRecord(e);
        let isPayingCC = isCreditCardPayRecord(e);

        if (isTransfer) {
            if (e.user === userName) {
                if (method === '銀行') bank -= amt;
                else if (method === '信用卡') credit -= amt;
                else cash -= amt;
            }
            let tUsers = e.parsedTargets || [];
            if (tUsers.includes(userName) && e.user !== userName) {
                let split = (amt / Math.max(tUsers.length, 1));
                if (method === '銀行') bank += split;
                else if (method === '信用卡') credit += split;
                else cash += split;
            }
        } else if (isCashDeposit) {
            // 現金存入：付款人扣現金、被使用者加銀行
            if (e.user === userName) {
                cash -= amt;
            }
            let tUsers = (e.parsedTargets && e.parsedTargets.length > 0) ? e.parsedTargets : [e.user];
            if (tUsers.includes(userName)) {
                let split = amt / tUsers.length;
                bank += split;
            }
        } else if (isCashWithdraw) {
            // 現金轉出（銀行領現金）：付款人扣銀行、被使用者加現金
            if (e.user === userName) {
                bank -= amt;
            }
            let tUsers = (e.parsedTargets && e.parsedTargets.length > 0) ? e.parsedTargets : [e.user];
            if (tUsers.includes(userName)) {
                let split = amt / tUsers.length;
                cash += split;
            }
        } else {
            if (e.user === userName) {
                if (method === '現金') {
                    if (e.type === '收入') cash += amt;
                    else if (e.type === '支出') {
                        cash -= amt;
                        if (isPayingCC) credit += amt; 
                    }
                } else if (method === '銀行') {
                    if (e.type === '收入') bank += amt;
                    else if (e.type === '支出') {
                        bank -= amt;
                        if (isPayingCC) credit += amt; 
                    }
                } else if (method === '信用卡') {
                    if (e.type === '收入') credit += amt; 
                    else if (e.type === '支出') credit -= amt; 
                }
            }
        }
    });
    return { cash, bank, credit };
};
const getUnallocatedBalance=window.getUserBalance;
window.getUserBalance=function(userName){const b=getUnallocatedBalance(userName);if(currentLedgerName()==='日常帳本'){const m=fundTotals(financeRecords());for(const method of ['現金','銀行']){const x=m.get(fundKey(userName,method));if(x)b[method==='現金'?'cash':'bank']-=x.savings+x.rent;}}return b;};

window.openAdjustBalanceModal = function(userName) {
    currentAdjustUser = userName;
    currentSysBalances = getUnallocatedBalance(userName); // 校正輸入實際帳戶餘額（含預留及存款）
    
    document.getElementById('adjUserName').innerText = userName;
    document.getElementById('adjAccountType').value = '現金'; 
    
    window.updateAdjustDisplay();
    document.getElementById('adjustBalanceModal').showModal();
};

// Daily credit correction uses the exact same debt master and pending review as the loan ledger.
function dailyCorrectionCards(owner){
    return [...financeTotals(financeRecords()).debts.values()].filter(x=>x.kind==='信用卡'&&x.owner===owner&&isMoneyOwner(x.owner)).sort((a,b)=>a.name.localeCompare(b.name));
}
window.updateAdjustDisplay = function() {
    const type=fVal('adjAccountType'),card=type==='信用卡',select=fEl('adjCardSelect'),actual=fEl('adjActualBalance'),btn=fEl('adjSubmitBtn');
    fEl('adjCardWrap').hidden=!card;select.disabled=!card;
    fEl('adjBalanceWrap').hidden=card;fEl('adjActualWrap').hidden=card;actual.disabled=card;
    fEl('adjDiffDisplay').hidden=card;btn.textContent=card?'下一步':'儲存';btn.disabled=false;
    if(card){
        const cards=dailyCorrectionCards(currentAdjustUser);
        select.replaceChildren();
        if(!cards.length){select.add(new Option('尚未登記信用卡',''));btn.disabled=true;return;}
        for(const x of cards)select.add(new Option(x.name,x.name));
        return;
    }
    const sysBal=type==='現金'?currentSysBalances.cash:currentSysBalances.bank;
    fEl('adjSysBalance').innerText=sysBal.toLocaleString();actual.value=sysBal;
    fEl('adjDiffDisplay').innerText='差額：$0';
};

window.submitBalanceAdjustment = async function() {
    if(fVal('adjAccountType')==='信用卡'){
        const x=dailyCorrectionCards(currentAdjustUser).find(c=>c.name===fVal('adjCardSelect'));
        if(!x)return alert('請選擇已登記的信用卡。');
        // Check before closing so an existing pending correction does not lose the selection.
        if(financeRecords().some(r=>r.action==='debtAdjust'&&r.reviewPending===true&&debtKey(r)===JSON.stringify([x.owner,x.kind,x.name])))return alert('此信用卡已有待校正差額，請到日常帳本 → 異常處理。');
        fEl('adjustBalanceModal').close();openDebtCorrection(x);return;
    }
    const actualInput=document.getElementById('adjActualBalance');
    if(actualInput.value.trim()===''||!Number.isFinite(Number(actualInput.value)))return alert('請輸入正確金額。');
    let actual = Number(actualInput.value);
    let type = document.getElementById('adjAccountType').value;
    let sysBal = type === '現金' ? currentSysBalances.cash : (type === '銀行' ? currentSysBalances.bank : currentSysBalances.credit);
    
    if(rawExpensesList.some(e=>!e.isDeleted&&e.ledgerName==='日常帳本'&&e.user===currentAdjustUser&&e.payMethod===type&&isCashCorrection(e)))return alert('此帳戶已有待校正差額，請先到異常頁處理。');
    let diff = fRound(actual - sysBal);
    
    if (diff === 0) {
        document.getElementById('adjustBalanceModal').close();
        return;
    }

    const btn = document.getElementById('adjSubmitBtn');
    btn.innerText = '處理中...'; btn.disabled = true;

    const ledger = document.getElementById('globalLedgerSelect') ? document.getElementById('globalLedgerSelect').value : '日常帳本';
    const id = Date.now().toString();
    const nowTs = getSyncTimestamp();

    const data = {
        id: id,
        date: formatDate(new Date()),
        type: diff > 0 ? '收入' : '支出',
        amount: Math.abs(diff),
        payMethod: type, 
        user: currentAdjustUser,
        targetUser: currentAdjustUser,
        mainCategory: `未選擇大項目(${type}校正)`, 
        subCategory: '未選擇小項目',
        project: '',
        content: `手動${type}校正差額`,
        correctionTarget: actual,
        ledgerName: ledger,
        isRepaid: false,
        isDeleted: false,
        updatedAt: nowTs
    };

    try {
        await Promise.all([
            setDoc(doc(db, "expenses", id), data),
            updateSyncMeta('expense', nowTs)
        ]);
        rawExpensesList.push(data);
        saveCurrentCache(ledger);
        processAndRenderAll();

        alert(`已將${type}差額新增至「異常」明細！\n請前往異常分頁補齊分類。`);
        document.getElementById('adjustBalanceModal').close();
    } catch(err) {
        alert('校正失敗：' + err.message);
    } finally {
        btn.innerText = '儲存'; btn.disabled = false;
    }
};

function renderSimpleList(containerId, type, icon) {
    const el = document.getElementById(containerId);
    if(el) {
        el.innerHTML = appData[type].map(item => `
            <li class="cat-item">
                <div class="item-header">
                    <div class="item-icon">${icon}</div>
                    <div class="item-content">${type==='帳本'?ledgerDisplayName(item.name):item.name}</div>
                    <div class="item-actions">
                        ${isProtectedLedger(type,item.id)?'<span style="font-size:12px;color:#888">內建</span>':`<button class="icon-btn-gray" onclick="openManageModal('edit', '${type}', '${item.id}', '${item.name}')">✎</button><button class="icon-btn-red" onclick="deleteItem('${type}', '${item.id}')">✕</button>`}
                    </div>
                </div>
            </li>
        `).join('');
    }
}

window.updateFormDropdowns = function() {
    const userSel = document.getElementById('user');
    const targetUserSel = document.getElementById('targetUser');
    const mainSel = document.getElementById('mainCategory');
    const projectSel = document.getElementById('project');
    
    const curUser = userSel ? userSel.value : '';
    const curTarget = targetUserSel ? targetUserSel.value : '';
    const curMain = mainSel ? mainSel.value : '';
    const curProject = projectSel ? projectSel.value : '';

    if(userSel) {
        const oldPayer = fVal('expenseOperation')==='edit' ? [...validExpenseData,...exceptionExpenseData].find(x=>String(x.id)===fVal('expenseId'))?.user : '';
        fillFinanceOptions('user',[['','請選擇'],...moneyFormOwners(oldPayer).filter(n=>financeOwners().includes(n)).map(n=>[n,n])],curUser);
        userSel.options[0].disabled=true;
        if (curUser && [...userSel.options].some(o=>o.value===curUser)) userSel.value = curUser;
        else userSel.value = '';
    }

    if(targetUserSel) {
        targetUserSel.innerHTML = `<option value="" disabled>請選擇</option>` + appData['使用者'].map(i => `<option value="${i.name}">${i.name}</option>`).join('');
        if (curTarget && appData['使用者'].find(u => u.name === curTarget)) targetUserSel.value = curTarget;
        else targetUserSel.value = userSel.value; 
    }

    if(mainSel) {
        mainSel.innerHTML = `<option value="" disabled>請選擇</option>` + appData['大分類'].map(i => `<option value="${i.name}">${i.name}</option>`).join('');
        if(curMain && appData['大分類'].find(c => c.name === curMain)) mainSel.value = curMain;
        else mainSel.value = '';
    }

    if(projectSel) {
        projectSel.innerHTML = `<option value="">無</option>` + appData['專案'].map(i => `<option value="${i.name}">${i.name}</option>`).join('');
        if (curProject && appData['專案'].find(p => p.name === curProject)) projectSel.value = curProject;
        else projectSel.value = '';
    }

    window.updateFormSubCategory();
};

window.updateFormSubCategory = function() {
    const mainSel = document.getElementById('mainCategory');
    const subSel = document.getElementById('subCategory');
    if(!mainSel || !subSel) return;

    const curSub = subSel.value;
    const validSubs = appData['小分類'].filter(sub => sub.parentName === mainSel.value);
    
    if (validSubs.length > 0) {
        subSel.innerHTML = `<option value="" disabled>請選擇</option>` + validSubs.map(i => `<option value="${i.name}">${i.name}</option>`).join('');
        if (curSub && validSubs.find(s => s.name === curSub)) subSel.value = curSub;
        else subSel.value = '';
    } else {
        subSel.innerHTML = `<option value="" disabled selected>無小分類</option>`;
    }
};
// ===== 家庭預算及分類整理（2026-12-11） =====
const BUDGET_GROUPS = ['老婆','老公','共用'];
const BUDGET_CATS = ['固定支出','飲食','交通','居家生活','非定期必要支出','寵物','醫療','美容保養','運動健身','娛樂休閒','個人購物','訂閱','其他服務'];
const BUDGET_DEFAULTS = {
  老婆:[42000,8500,3500,3500,1500,6000,2500,1000,0,500,500,300,200],
  老公:[10000,6500,7500,2000,1500,0,500,0,0,1000,500,500,0],
  共用:[0,13000,1000,1500,2000,500,500,0,0,1500,0,0,0]
};
const BUDGET_ICONS = {'固定支出':'🏠','飲食':'🍽️','交通':'🚗','居家生活':'🧺','非定期必要支出':'🛠️','寵物':'🐱','醫療':'💊','美容保養':'💄','運動健身':'🏋️','娛樂休閒':'🎮','個人購物':'🛍️','訂閱':'📱','其他服務':'🧾'};
const budgetMoney = n=>'$'+Number(n).toLocaleString('zh-TW',{maximumFractionDigits:2});
const budgetEscape = s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const budgetLedger = ()=>document.getElementById('globalLedgerSelect').value || '日常帳本';
const budgetDocId = ledger=>'household_budget_v1_'+encodeURIComponent(ledger);
function mergedBudgetActive(){
  const value=id=>document.getElementById(id)?.value;
  const checked=id=>document.getElementById(id)?.checked;
  return !isFinanceLedger() && value('chartInOutSelect')==='支出' && value('chartTimeSelect')==='本月'
    && (!value('chartUserSelect') || value('chartUserSelect')==='全付款人')
    && !checked('chartShowUnrepaid') && !checked('chartShowCheckout') && !checked('chartShowTransfer')
    && window.getSelectedProjects().includes('全專案');
}
const budgetInitial = ledger=>Object.fromEntries(BUDGET_GROUPS.map(u=>[u,{startDay:u==='老公'?25:1,limits:ledger==='日常帳本'?Object.fromEntries(BUDGET_CATS.map((c,i)=>[c,BUDGET_DEFAULTS[u][i]])): {}}]));
function getBudgetConfig(){
  const ledger=budgetLedger();
  const saved=rawManageList.find(d=>d.type==='預算設定'&&d.ledgerName===ledger);
  const base=budgetInitial(ledger);
  if(saved?.groups) for(const u of BUDGET_GROUPS) if(saved.groups[u]) base[u]={startDay:saved.groups[u].startDay||base[u].startDay,limits:{...(saved.groups[u].limits||{})}};
  return base;
}
function mappedCategory(e){return e.mainCategory||'未分類';}
function isBudgetExpense(e){return e.type==='支出' && e.mainCategory!==NON_EXPENSE_MAIN && e.mainCategory!=='收入' && !isTransferRecord(e)&&!isCheckoutRecord(e)&&!isCreditCardPayRecord(e)&&!isCashDepositRecord(e)&&!isCashWithdrawRecord(e);}
function budgetMonth(){
  const now=new Date(), y=Number(document.getElementById('chartYearSelect')?.value)||now.getFullYear(), m=Number(document.getElementById('chartMonthSelect')?.value)||now.getMonth()+1;
  return `${y}-${String(m).padStart(2,'0')}`;
}
function cycleRange(month,day){
  const [y,m]=month.split('-').map(Number);
  const d=Math.max(1,Math.min(28,Number(day)||1));
  const start=d===1?new Date(y,m-1,1):new Date(y,m-2,d);
  const end=d===1?new Date(y,m,0):new Date(y,m-1,d-1);
  return [formatDate(start),formatDate(end)];
}
function budgetSelectedGroups(){
  const selected=window.getSelectedChartTargets();
  if(!selected.includes('全被使用者'))return [...new Set(selected)];
  return [...new Set([...BUDGET_GROUPS,...validExpenseData.flatMap(e=>e.parsedTargets?.length?e.parsedTargets:[e.targetUser||e.user]).filter(Boolean)])];
}
function budgetExpenseAmount(e,groups,config,month){
  if(!isBudgetExpense(e)||!e.date)return 0;
  const targets=[...new Set(e.parsedTargets?.length?e.parsedTargets:[e.targetUser||e.user])].filter(Boolean);
  if(!targets.length)return 0;
  const amount=Number(e.amount)||0;
  return targets.reduce((sum,u)=>{
    if(!groups.includes(u))return sum;
    const [start,end]=cycleRange(month,config[u].startDay);
    return sum+(e.date>=start&&e.date<=end?amount/targets.length:0);
  },0);
}
function budgetRows(){
  const config=getBudgetConfig(), groups=budgetSelectedGroups(), month=budgetMonth();
  for(const u of groups)if(!Object.hasOwn(config,u))Object.defineProperty(config,u,{value:{startDay:1,limits:{}},enumerable:true});
  const rows=new Map();
  function row(c){if(!rows.has(c))rows.set(c,{total:0,limit:0,configured:false,missing:false,subs:new Map()});return rows.get(c);}
  for(const u of groups) for(const [c,v] of Object.entries(config[u].limits)) if(budgetCategories(config,u).includes(c)&&typeof v==='number'&&Number.isFinite(v)&&v>=0){const r=row(c);r.limit+=v;r.configured=true;}
  for(const e of validExpenseData){
    const a=budgetExpenseAmount(e,groups,config,month);if(a===0)continue;
    const c=mappedCategory(e),r=row(c);r.total+=a;r.subs.set(e.subCategory,(r.subs.get(e.subCategory)||0)+a);
    for(const u of groups) if(budgetExpenseAmount(e,[u],config,month)!==0 && typeof config[u].limits[c]!=='number')r.missing=true;
  }
  return {config,groups,month,rows};
}
function budgetLabel(total,limit,configured){
  if(!configured)return '<span class="budget-unset">未設定</span>';
  const pct=limit===0?(total>0?'—':'0%'):(Math.round(total/limit*1000)/10)+'%';
  const over=total>limit;
  return `<span class="budget-pct ${over?'budget-over':''}">${pct}</span><span class="budget-rem ${over?'budget-over':''}"><span class="budget-rem-label">${over?'超支':'剩'}</span><strong>${budgetMoney(Math.abs(limit-total))}</strong></span>`;
}
function renderBudgetChart(){
  const {config,groups,month,rows}=budgetRows();
  const note=document.getElementById('budgetCycleText');
  note.hidden=true;note.textContent='';
  const container=document.getElementById('customChartBars'), summary=document.getElementById('chartSummaryText');
  const total=[...rows.values()].reduce((s,r)=>s+r.total,0),limit=[...rows.values()].reduce((s,r)=>s+r.limit,0);
  const complete=groups.length>0&&[...rows.values()].some(r=>r.configured)&&[...rows.values()].every(r=>!r.missing&&r.configured);
  summary.innerHTML=`<span class="budget-summary-main">總支出 <b>${budgetMoney(total)}</b></span><span class="budget-summary-meta">${budgetLabel(total,limit,complete)}</span>`;
  const box=summary.closest('.chart-summary-box');box.style.background='#ffebee';box.style.borderColor='#ffcdd2';summary.style.color='#b71c1c';
  const max=Math.max(1,...[...rows.values()].map(r=>Math.abs(r.total)));
  const keys=[...rows.keys()].sort((a,b)=>rows.get(b).total-rows.get(a).total);
  container.innerHTML=keys.map(c=>{
    const r=rows.get(c), configured=r.configured&&!r.missing;
    const pct=configured?(r.limit===0?(r.total>0?100:0):Math.max(0,Math.min(100,r.total/r.limit*100))):Math.max(0,Math.min(100,Math.abs(r.total)/max*100));
    const subs=[...r.subs.entries()].sort((a,b)=>b[1]-a[1]).map(([s,v])=>`<div class="budget-sub"><span>▶ ${budgetEscape(s)}</span><b>${budgetMoney(v)}</b></div>`).join('');
    return `<div class="custom-bar-row budget-chart-row"><div class="bar-labels budget-chart-label" data-budget-detail="${budgetEscape(c)}"><span class="budget-cat-label">${budgetEscape(BUDGET_ICONS[c]||getIcon(c,'大分類'))} ${budgetEscape(c)}</span><span class="budget-chart-values"><b>${budgetMoney(r.total)}</b>${budgetLabel(r.total,r.limit,configured)}<span class="budget-arrow">▶</span></span></div><div class="bar-track ${configured?'budget-track':''}"><div class="bar-fill" style="width:${pct}%;background:#ef5350"></div></div><div class="budget-subs">${subs}</div></div>`;
  }).join('')||'<div class="empty-state">尚無預算或支出資料</div>';
  container.querySelectorAll('[data-budget-detail]').forEach(el=>el.onclick=()=>window.openChartDetail(el.dataset.budgetDetail,"budget"));
}
let lastNavLedger = null;
function refreshLedgerMode(){
  const fin=isFinanceLedger(),stock=isStockLedger(), ledger=currentLedgerName();
  fEl('dailyFinanceLinks').hidden=true;
  fEl('dailyCalendarSection').hidden=stock;
  fEl('toggleGroupBtn').hidden=stock;
  fEl('fabAddBtn').textContent=stock?'新增':'+';
  fEl('fabAddBtn').classList.toggle('stock-add-btn',stock);
  if(stock)fEl('dailyDetailTitle').textContent='交易明細';
  fEl('financeFormLinks').hidden=ledger!=='日常帳本';
  fEl('financePanel').hidden=!fin;
  fEl('originalChartFilters').hidden=false;
  fEl('stockChartNote').hidden=true;
  const tab=document.querySelector('[data-target="manage-content-budgets"]');
  if(fin && tab.classList.contains('active'))document.querySelector('[data-target="manage-content-ledgers"]').click();
  tab.hidden=fin;
  const titles=stock?{'page-funds':['💰','資金'],'page-finance-extra':['💰','存款'],'page-finance-overview':['📈','持股'],'page-home':['🧾','明細'],'page-finance-insights':['📊','損益']}:{'page-funds':['💰','資金'],'page-finance-overview':['🏦','貸款'],'page-finance-extra':['💳','信用卡'],'page-finance-insights':['🧾','還款']};
  const nav=document.querySelector('.bottom-nav');
  const items=[...nav.querySelectorAll('.nav-item')];
  for(const item of items){const t=item.dataset.target;item.hidden=fin?!titles[t]:t.startsWith('page-finance-');if(fin&&titles[t]){item.querySelector('.icon').textContent=titles[t][0];item.querySelector('span').textContent=titles[t][1];item.style.order=Object.keys(titles).indexOf(t);}else{item.style.order='';if(t==='page-home'){item.querySelector('.icon').textContent='📅';item.querySelector('span').textContent='明細';}}}
  if(lastNavLedger!==ledger){lastNavLedger=ledger;const target=fin?'page-funds':'page-home';document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id===target));items.forEach(n=>n.classList.toggle('active',n.dataset.target===target));fEl('headerTitle').textContent=fin?titles[target][1]:'日概況';}
}
function syncBudgetModeUI(){window.renderChart();}
function budgetCategories(config,u){
  return [...new Set(appData['大分類'].filter(c=>!['收入',NON_EXPENSE_MAIN].includes(c.name)&&c.flowType!=='收入').map(c=>c.name))];
}
let budgetDraft=null,budgetDraftLedger='',budgetDirty=false;
function refreshBudgetEditor(force=false){
  const el=document.getElementById('budgetEditor');if(!el||isFinanceLedger())return;
  const ledger=budgetLedger();
  if(!budgetDraft||budgetDraftLedger!==ledger||force||!budgetDirty){budgetDraft=JSON.parse(JSON.stringify(getBudgetConfig()));budgetDraftLedger=ledger;budgetDirty=false;}
  const group=document.getElementById('budgetEditGroup').value||'老婆', data=budgetDraft[group];
  document.getElementById('budgetStartDay').value=data.startDay;
  el.innerHTML=budgetCategories(budgetDraft,group).map(c=>`<div class="budget-edit-group"><div class="budget-edit-row"><button type="button" class="budget-expand" aria-expanded="false"><span>▸</span> ${budgetEscape(getIcon(c,'大分類')||BUDGET_ICONS[c]||'📁')} ${budgetEscape(c)}</button><input aria-label="${budgetEscape(c)}預算上限" type="number" min="0" step="1" inputmode="numeric" data-budget-cat="${budgetEscape(c)}" value="${typeof data.limits[c]==='number'?data.limits[c]:''}" placeholder="不限制"></div><div class="budget-edit-subs" hidden>${[...new Set(appData['小分類'].filter(x=>x.parentName===c).map(x=>x.name))].map(n=>`<div>${budgetEscape(n)}</div>`).join('')||'<div>無小項目</div>'}</div></div>`).join('');
  el.querySelectorAll('.budget-expand').forEach(b=>b.onclick=()=>{const sub=b.closest('.budget-edit-group').querySelector('.budget-edit-subs');sub.hidden=!sub.hidden;b.setAttribute('aria-expanded',String(!sub.hidden));b.querySelector('span').textContent=sub.hidden?'▸':'▾';});
  el.querySelectorAll('input').forEach(input=>input.oninput=()=>{
    budgetDirty=true; const v=input.value.trim();if(v==='')delete data.limits[input.dataset.budgetCat];else if(Number.isFinite(Number(v))&&Number(v)>=0)data.limits[input.dataset.budgetCat]=Number(v);updateBudgetEditorTotal();
  });updateBudgetEditorTotal();
}
function updateBudgetEditorTotal(){if(!budgetDraft)return;const u=document.getElementById('budgetEditGroup').value;const sum=x=>Object.entries(x.limits).filter(([c])=>budgetCategories(budgetDraft,u).includes(c)).reduce((s,[,v])=>s+v,0);document.getElementById('budgetEditTotal').textContent=`${u}：${budgetMoney(sum(budgetDraft[u]))} ／ 三組合計：${budgetMoney(Object.values(budgetDraft).reduce((s,x)=>s+sum(x),0))}`;}
async function saveBudgetSettings(){
  if(isFinanceLedger())return;
  const btn=document.getElementById('budgetSaveBtn');if(!budgetDraft||budgetDraftLedger!==budgetLedger())return;
  if([...document.querySelectorAll('#budgetEditor input')].some(el=>!el.checkValidity()) || Object.values(budgetDraft).some(g=>Object.values(g.limits).some(v=>!Number.isSafeInteger(v)||v<0))){alert('請輸入有效的非負整數預算。');return;}
  const ledger=budgetLedger(),id=budgetDocId(ledger),ts=getSyncTimestamp(),payload={id,type:'預算設定',ledgerName:ledger,groups:JSON.parse(JSON.stringify(budgetDraft)),updatedAt:ts};btn.disabled=true;
  try{const batch=writeBatch(db);batch.set(doc(db,'manageData',id),payload);batch.set(doc(db,'manageData',SYNC_META_DOC_ID),{id:SYNC_META_DOC_ID,type:SYNC_META_TYPE,manageUpdatedAt:ts},{merge:true});await batch.commit();rawManageList=rawManageList.filter(x=>x.id!==id);rawManageList.push(payload);saveCurrentCache(ledger);budgetDirty=false;refreshBudgetEditor(true);window.renderChart();alert('預算已儲存並同步。');}catch(err){alert('預算儲存失敗：'+err.message);}finally{btn.disabled=false;}
}
function initBudgetUI(){
  document.getElementById('budgetEditGroup').onchange=()=>refreshBudgetEditor();
  document.getElementById('budgetStartDay').onchange=e=>{const u=document.getElementById('budgetEditGroup').value;budgetDraft[u].startDay=Number(e.target.value);budgetDirty=true;};
  document.getElementById('budgetSaveBtn').onclick=lockLedgerWrite(saveBudgetSettings);
  document.querySelector('[data-target="manage-content-budgets"]').addEventListener('click',()=>refreshBudgetEditor());
  syncBudgetModeUI();
}


// Keep current ledger stable until a mutation completes.
function lockLedgerWrite(fn) {return async function(...args) {
  if(isSyncing)return alert('資料同步中，請稍後再操作。');
  pendingLedgerWrites++; const sel=document.getElementById('globalLedgerSelect');if(sel)sel.disabled=true;
  try{return await fn.apply(this,args);}finally{pendingLedgerWrites--;if(sel&&!pendingLedgerWrites&&!isSyncing)sel.disabled=false;}
};}
for(const k of ['quickAdd','deleteExpense','deleteItem','submitBalanceAdjustment','toggleRepayStatus'])window[k]=lockLedgerWrite(window[k]);
for(const id of ['expenseForm','manageItemForm']){const el=document.getElementById(id);el.onsubmit=lockLedgerWrite(el.onsubmit);}

// ===== 股票與貸款：單一交易主檔 + 日常現金流原子連動 =====
const FINANCE_TYPE='金融連動交易';
const STOCK_ACTIONS=['buy','sell','stockOpen'];
const LEGACY_FIN_ACTIONS=['legacyStockOut','legacyStockIn','legacyLoanRepay','legacyCardRepay'];
const FUND_ACTIONS=['saveDeposit','saveWithdraw','saveAdjust','rentReserve','rentRelease','rentPay'];
const ALLOCATION_ACTIONS=FUND_ACTIONS.filter(a=>a!=='rentPay');
const CASH_ACTIONS=['buy','sell','repay','cardSpend',...LEGACY_FIN_ACTIONS,...FUND_ACTIONS.filter(a=>a!=='saveAdjust')];
const FIN_ACTION_LABEL={saveAdjust:'存款校正',saveDeposit:'存入存款',saveWithdraw:'取出存款',rentReserve:'預留房租',rentRelease:'解除房租預留',rentPay:'繳房租',buy:'股票買進',sell:'股票賣出',stockOpen:'期初持股',debtOpen:'期初欠款',debtAdd:'新增欠款',repay:'還款',cardSpend:'刷卡消費',legacyStockOut:'歷史股票支出',legacyStockIn:'歷史股票收入',legacyLoanRepay:'歷史貸款還款',legacyCardRepay:'歷史信用卡還款'};
const fEl=id=>document.getElementById(id);
const fVal=id=>fEl(id).value;
const fNum=id=>Number(fVal(id)||0);
const fRound=n=>Math.round((n+Number.EPSILON)*100)/100;
const fMoney=n=>budgetMoney(fRound(n));
const fText=budgetEscape;
const financeRecords=()=>rawManageList.filter(r=>r.type===FINANCE_TYPE&&r.isDeleted!==true);
const financeRecordForExpense=id=>financeRecords().find(r=>r.id===String(id));
const stockKey=r=>JSON.stringify([r.owner,r.stockCode]);
const debtKey=r=>JSON.stringify([r.owner,r.debtKind,r.debtName]);
const financeSort=(a,b)=>a.date.localeCompare(b.date)||Number(a.createdAt||0)-Number(b.createdAt||0)||a.id.localeCompare(b.id);
// V22: only independently stored ledger records can be opted out of a correction.
// Keep an explicit snapshot, never silently lose the prior entry or create a duplicate ID.
function linkSnapshot(r){const {dailyLinkSnapshot,debtLinkSnapshot,...base}=r;return base;}
function debtLinkRecord(r){return r.action==='cardSpend'&&r.debtLinkSnapshot?{...r.debtLinkSnapshot,id:r.id,updatedAt:r.updatedAt,isDeleted:r.isDeleted}:r;}
function restoreLinkOptions(r,item,prior){
 if(r.action==='debtOpen'&&r.debtKind==='信用卡'){
  const v=item.includeInDaily;if(v!==undefined&&v!==''){if(![true,false,'true','false'].includes(v))throw Error('信用卡計入資金設定無效');r.includeInDaily=v===true||v==='true';}else if(prior?.includeInDaily!==undefined)r.includeInDaily=prior.includeInDaily;
 }
 for(const [key,actions] of [['dailyLinkSnapshot',['buy','sell','repay']],['debtLinkSnapshot',['cardSpend']]]){
  if(!actions.includes(r.action))continue;
  const v=item[key];if(v===undefined){if(prior?.[key])r[key]=prior[key];continue;}if(!v)continue;
  let x;try{x=JSON.parse(v);}catch{throw Error('連動快照格式錯誤：'+r.id);}
  if(!x||typeof x!=='object'||x.id!==r.id||x.action!==r.action||x.ledgerName!==r.ledgerName||x.type!==FINANCE_TYPE||x.isDeleted===true||!financeOwners().includes(x.owner)||!financeOwners().includes(x.payer)||!['銀行','現金','信用卡'].includes(x.method)||!/^\d{4}-\d{2}-\d{2}$/.test(x.date)||!Number.isFinite(x.amount)||x.amount<=0||x.dailyLinkSnapshot||x.debtLinkSnapshot)throw Error('連動快照資料不完整：'+r.id);
  if(['repay','cardSpend'].includes(x.action)&&(!x.debtName||!['信用卡','貸款'].includes(x.debtKind)))throw Error('連動欠款資料不完整：'+r.id);
  if(x.action==='cardSpend'&&(x.debtKind!=='信用卡'||x.method!=='信用卡'||x.owner!==x.payer))throw Error('連動刷卡快照無效：'+r.id);
  if(['buy','sell'].includes(x.action)&&(!x.stockCode||!Number.isFinite(x.quantity)||!Number.isFinite(x.unitPrice)||!Number.isFinite(x.fee)||!Number.isFinite(x.tax)))throw Error('連動股票快照無效：'+r.id);
  r[key]=linkSnapshot(x);
 }
}
function cardDailyAvailable(x){return !x||x.includeInDaily===false||x.limit==null?0:x.limit-x.balance;}
function financeTotals(records,strict=false){
  const stocks=new Map(),debts=new Map();
  if(strict)fundTotals(records,true);
  for(const r of records.map(debtLinkRecord).sort(financeSort)){
    if(r.action==='debtAdjust'&&r.reviewPending===true)continue;
    if(FUND_ACTIONS.includes(r.action))continue;
    if(LEGACY_FIN_ACTIONS.includes(r.action))continue; // 舊金流不推算持股或剩餘欠款
    if(STOCK_ACTIONS.includes(r.action)){
      const k=stockKey(r);let x=stocks.get(k)||{owner:r.owner,code:r.stockCode,name:r.stockName,quantity:0,cost:0,realized:0,bought:0,sold:0};
      if(r.stockName)x.name=r.stockName;
      if(r.action==='sell'){
        if(strict&&x.unknownCost>0)throw Error('此股票有未填股數的買進紀錄，請先補齊股數再賣出。');if(strict&&r.quantity>x.quantity)throw Error(`${r.owner} ${r.stockCode} 在 ${r.date} 賣出股數超過持股，請先補入期初持股／買進明細。`);
        const cost=x.quantity>0?x.cost*r.quantity/x.quantity:0;x.quantity-=r.quantity;x.cost-=cost;x.realized+=r.amount-cost;x.sold+=r.amount;x.saleCount=(x.saleCount||0)+1;if(x.quantity===0)x.cost=0;
      }else{x.quantity+=r.quantity;x.cost+=r.amount;if(r.costOnly||!r.quantity)x.unknownCost=(x.unknownCost||0)+r.amount;if(r.action==='buy')x.bought+=r.amount;}
      stocks.set(k,x);
    }else{
      const k=debtKey(r);let x=debts.get(k)||{owner:r.owner,kind:r.debtKind,name:r.debtName,original:0,paid:0,balance:0};
      if(r.debtKind==='貸款'){if(!x.loanCategory)x.loanCategory=inferLoanCategory(r.debtName);if(r.action==='debtOpen'&&LOAN_CATEGORIES.includes(r.loanCategory))x.loanCategory=r.loanCategory;else if(!x.loanCategoryExplicit&&LOAN_CATEGORIES.includes(r.loanCategory))x.loanCategory=r.loanCategory;if(r.action==='debtOpen'){x.openId=x.openId||r.id;if(LOAN_CATEGORIES.includes(r.loanCategory))x.loanCategoryExplicit=true;}}
      if(r.action==='debtOpen'&&r.debtKind==='信用卡'){if(strict&&x.openId&&x.openId!==r.id)throw Error('信用卡已登記期初欠款：'+r.debtName);x.openId=r.id;x.openDate=r.date;x.includeInDaily=r.includeInDaily!==false;if(r.creditLimit!=null)x.limit=r.creditLimit;}
      if(strict&&r.debtKind==='信用卡'&&['cardSpend','repay'].includes(r.action)&&!x.openId)throw Error('刷卡日期早於信用卡期初登記：'+r.debtName);
      if(r.action==='debtAdjust'){if(r.debtKind==='信用卡'&&r.creditLimit!=null)x.limit=r.creditLimit;x.balance=fRound(x.balance+r.amount);if(strict&&x.balance<0)throw Error('校正後欠款不可為負數');}
      else if(r.action==='repay'){x.paid=fRound(x.paid+r.amount);x.balance=fRound(x.balance-r.amount);if(strict&&x.balance<0)throw Error(`${r.owner} ${r.debtName} 在 ${r.date} 還款金額超過剩餘欠款，請檢查期初欠款及還款金額。`);}
      else{x.original=fRound(x.original+r.amount);x.balance=fRound(x.balance+r.amount);}
      debts.set(k,x);
    }
  }return {stocks,debts};
}
function financeDescription(r){
  if(FUND_ACTIONS.includes(r.action))return `${FIN_ACTION_LABEL[r.action]}${r.memo?'｜'+r.memo:''}`;
  if(STOCK_ACTIONS.includes(r.action))return `${r.stockCode} ${r.stockName||''}｜${r.quantity.toLocaleString()} 股 × ${r.unitPrice} 元${r.fee?`｜手續費 ${fMoney(r.fee)}`:''}${r.tax?`｜交易稅 ${fMoney(r.tax)}`:''}${r.memo?'｜'+r.memo:''}`;
  return `${r.debtName}（${r.debtKind}）${r.action==='repay'?`｜還款 ${fMoney(r.amount)}`:''}${r.memo?'｜'+r.memo:''}`;
}
function financeBaseExpense(r){return {id:r.id,date:r.date,amount:r.amount,payMethod:r.method||'銀行',user:r.payer||r.owner,targetUser:r.owner,project:'',content:fText(financeDescription(r)),isRepaid:true,isDeleted:false,updatedAt:r.updatedAt,financeId:r.id,financeAction:r.action,stockCode:r.stockCode||'',stockName:r.stockName||'',quantity:r.quantity||0,unitPrice:r.unitPrice||0,fee:r.fee||0,tax:r.tax||0,debtName:r.debtName||'',debtKind:r.debtKind||''};}
function financeViewExpense(r,raw=false){
  if(!raw)r=debtLinkRecord(r);
  if(FUND_ACTIONS.includes(r.action))return {...financeBaseExpense(r),ledgerName:r.ledgerName,mainCategory:r.action==='rentPay'?'固定支出':r.ledgerName===STOCK_LEDGER?'存款':NON_EXPENSE_MAIN,subCategory:r.action==='rentPay'?'房租':FIN_ACTION_LABEL[r.action],type:['saveWithdraw','rentRelease'].includes(r.action)?'收入':'支出'};
  if(LEGACY_FIN_ACTIONS.includes(r.action))return {...legacyDailyExpense(r),ledgerName:r.ledgerName,user:r.owner,targetUser:r.owner,mainCategory:r.ledgerName===STOCK_LEDGER?'股票交易':r.action==='legacyCardRepay'?'信用卡債務':'貸款債務',subCategory:FIN_ACTION_LABEL[r.action]};
  let mainCategory,subCategory,type;
  if(STOCK_ACTIONS.includes(r.action)){mainCategory='股票交易';subCategory=FIN_ACTION_LABEL[r.action];type=r.action==='sell'?'收入':'支出';}
  else{mainCategory=r.debtKind==='信用卡'?'信用卡債務':'貸款債務';subCategory=r.action==='debtAdjust'?'校正':r.action==='cardSpend'?'刷卡消費':r.action==='repay'?(r.debtKind==='信用卡'?'信用卡還款':'貸款還款'):r.action==='debtOpen'?(r.debtKind==='信用卡'?'期初信用卡':'期初貸款'):(r.debtKind==='信用卡'?'新增信用卡欠款':'新增貸款');type=r.action==='repay'?'支出':'收入';}
  return {...financeBaseExpense(r),user:r.owner,targetUser:r.owner,ledgerName:r.ledgerName,mainCategory,subCategory,type};
}
function financeDailyExpense(r){
  if(r.dailyLinkSnapshot&&['buy','sell','repay'].includes(r.action))return financeDailyExpense({...r.dailyLinkSnapshot,id:r.id,updatedAt:r.updatedAt,isDeleted:r.isDeleted});
  if(r.action==='saveAdjust')return null; // 僅更正專款配置；實際銀行／現金餘額不變。
  if(FUND_ACTIONS.includes(r.action))return {...financeBaseExpense(r),ledgerName:'日常帳本',mainCategory:r.action==='rentPay'?'固定支出':NON_EXPENSE_MAIN,subCategory:r.action==='rentPay'?'房租':FIN_ACTION_LABEL[r.action],type:['saveWithdraw','rentRelease'].includes(r.action)?'收入':'支出',targetUser:r.action==='rentPay'?r.dailyTarget||r.owner:r.owner,project:r.dailyProject||'',isRepaid:!!r.dailyRepaid,content:r.memo||''};
  if(LEGACY_FIN_ACTIONS.includes(r.action))return legacyDailyExpense(r);
  if(!CASH_ACTIONS.includes(r.action))return null;
  if(r.action==='cardSpend')return {...financeBaseExpense(r),ledgerName:'日常帳本',type:'支出',payMethod:'信用卡',user:r.payer,targetUser:r.dailyTarget,mainCategory:r.dailyMain,subCategory:r.dailySub,project:r.dailyProject||'',content:r.memo||'',isRepaid:!!r.dailyRepaid};
  let mainCategory=NON_EXPENSE_MAIN,subCategory=FIN_ACTION_LABEL[r.action];
  if(r.action==='repay'){if(r.debtKind==='信用卡')subCategory='繳信用卡';else{mainCategory='固定支出';subCategory='貸款';}}
  return {...financeBaseExpense(r),ledgerName:'日常帳本',type:r.action==='sell'?'收入':'支出',mainCategory,subCategory};
}

function legacyFinanceRecord(item,ts){
    const action=item.legacyFinanceAction;
    if(!LEGACY_FIN_ACTIONS.includes(action))throw Error('未知歷史交易類型');
    const originalTarget=item.legacyTarget||item.targetUser||item.user, main=item.legacyMain||item.mainCategory,sub=item.legacySub||item.subCategory;
    const isStock=action==='legacyStockOut'||action==='legacyStockIn';
    const amount=Number(item.amount),method=item.payMethod==='存款'?'銀行':item.payMethod;
    if(!item.id||!/^\d{4}-\d{2}-\d{2}$/.test(item.date)||!item.user||!Number.isFinite(amount)||amount<=0||!['銀行','現金','信用卡'].includes(method)||!['支出','收入'].includes(item.type))throw Error('歷史資料不完整：'+item.id);
    if((action==='legacyStockIn')!==(item.type==='收入'))throw Error('歷史收支類型不符：'+item.id);
    if(isStock&&!(originalTarget==='股票'||sub==='股票'))throw Error('非股票歷史資料：'+item.id);
    if(action==='legacyLoanRepay'&&sub!=='貸款'||action==='legacyCardRepay'&&sub!=='繳信用卡')throw Error('非還款歷史資料：'+item.id);
    const owner=originalTarget==='股票'?item.user:originalTarget;
    return {id:String(item.id),type:FINANCE_TYPE,ledgerName:isStock?STOCK_LEDGER:LOAN_LEDGER,action,owner,payer:item.user,method,date:item.date,amount,memo:item.content||'',project:item.project||'',isRepaid:item.isRepaid===true||item.isRepaid==='true',originalType:item.type,legacyTarget:originalTarget,legacyMain:main,legacySub:sub,createdAt:Number(item.id)||0,updatedAt:ts,isDeleted:false};
}
function legacyDailyExpense(r){
    const stock=r.action==='legacyStockOut'||r.action==='legacyStockIn';
    return {id:r.id,date:r.date,type:r.originalType,amount:r.amount,payMethod:r.method,user:r.payer,targetUser:r.owner,mainCategory:stock?NON_EXPENSE_MAIN:r.action==='legacyCardRepay'?NON_EXPENSE_MAIN:'固定支出',subCategory:stock?FIN_ACTION_LABEL[r.action]:r.action==='legacyCardRepay'?'繳信用卡':'貸款',project:r.project||'',content:r.memo||'',ledgerName:'日常帳本',isRepaid:r.isRepaid,isDeleted:false,updatedAt:r.updatedAt,financeId:r.id,financeAction:r.action,legacyFinanceAction:r.action,legacyTarget:r.legacyTarget,legacyMain:r.legacyMain,legacySub:r.legacySub};
}

let financeEdit=null;
function fillFinanceOptions(id,options,selected){const e=fEl(id);e.replaceChildren();for(const [v,label] of options){const o=document.createElement('option');o.value=v;o.textContent=label;e.append(o);}if(options.some(([v])=>v===selected))e.value=selected;}
function financeOwners(){return appData['使用者'].map(u=>u.name).filter(u=>u&&u!=='股票');}
// Only spouses manage money. Keep the historical user registry for CSV, validation and old records.
function isMoneyOwner(name){return name==='老婆'||name==='老公';}
function moneyOwners(){return ['老婆','老公'];}
function moneyFormOwners(previous){return [...new Set([...moneyOwners(),...(previous&&!isMoneyOwner(previous)?[previous]:[])])];}
function registeredMoneyOwners(){return moneyOwners().filter(n=>financeOwners().includes(n));}
function fillFinanceDebts(selected){
  const owner=fVal('financeOwner'),kind=fVal('financeDebtKind');
  const {debts}=financeTotals(financeRecords());
  const opts=[['','請選擇欠款']];for(const [key,d] of debts)if(d.owner===owner&&d.kind===kind)opts.push([key,`${d.name}（剩 ${fMoney(d.balance)}）`]);
  fillFinanceOptions('financeDebtSelect',opts,selected||fVal('financeDebtSelect'));
}
function updateFinanceForm(){
  const a=fVal('financeAction'),stock=STOCK_ACTIONS.includes(a),cash=CASH_ACTIONS.includes(a),repay=a==='repay';
  fEl('financeStockFields').hidden=!stock;fEl('financeDebtFields').hidden=stock;fEl('financeCashFields').hidden=!cash;fEl('financeTaxWrap').hidden=a!=='sell';fEl('financeDebtNameWrap').hidden=stock||repay||fVal('financeDebtKind')!=='信用卡';fEl('financeDebtSelectWrap').hidden=!repay;
  fEl('financeLoanCategoryWrap').hidden=stock||repay||fVal('financeDebtKind')!=='貸款';fEl('financeLoanCategory').required=!fEl('financeLoanCategoryWrap').hidden;fEl('financeLoanCategory').disabled=fEl('financeLoanCategoryWrap').hidden;
  const card=a==='debtOpen'&&fVal('financeDebtKind')==='信用卡';fEl('financeCreditLimitWrap').hidden=!card;fEl('financeAmount').min=card?'0':'0.01';fEl('financeAmountLabel').firstChild.textContent=card?'目前欠款':repay?'還款金額':'欠款金額';
  fEl('financeOwnerLabel').textContent=repay?'還款人':stock?'持有人':'欠款人';fEl('financePayerWrap').hidden=!cash;fEl('financePayer').required=cash;fEl('financeMethod').required=cash;fEl('financeDebtSelect').required=repay;fEl('financeAmount').required=!stock;fEl('financeDebtName').required=!fEl('financeDebtNameWrap').hidden;fEl('financeDebtName').disabled=fEl('financeDebtNameWrap').hidden;fEl('financeCode').required=stock;fEl('financeDebtKind').required=!stock;fEl('financeTotalCost').required=a==='buy'&&!fNum('financeQty')&&!fNum('financePrice');fEl('financeQty').required=stock&&a!=='buy';fEl('financePrice').required=stock&&a!=='buy';fEl('financeTotalWrap').hidden=a==='sell';if(repay)fillFinanceDebts();refreshSellHoldings();financePreview();
}
function financePreview(){
  const a=fVal('financeAction');let msg='';
  if(STOCK_ACTIONS.includes(a)){const gross=fNum('financeQty')*fNum('financePrice'),fee=fNum('financeFee'),tax=a==='sell'?fNum('financeTax'):0,net=a==='sell'?gross-fee-tax:gross+fee;msg=`成交金額 ${fMoney(gross)}｜${a==='sell'?'實收':a==='buy'?'實付':'期初成本'} ${fMoney(net)}。${a==='stockOpen'?'不異動日常餘額。':'日常帳本同步 '+(a==='sell'?'入帳':'扣款')+'，不占生活預算。'}`;}
  else if(a==='repay'){const amount=fNum('financeAmount');msg=`實付 ${fMoney(amount)}｜剩餘應付總額減少 ${fMoney(amount)}。${fVal('financeDebtKind')==='信用卡'?'信用卡還款不重複計入消費預算。':'貸款還款列入日常固定支出預算。'}`;}
  else msg='登記應付欠款總額（本金與利息合計），不改動日常現金或銀行餘額；若有實際撥款請另行記錄。';
  fEl('financePreview').textContent=msg.split('。')[0];fEl('financePreview').hidden=!STOCK_ACTIONS.includes(a)&&a!=='repay';
}
function openFinanceForm(action='buy',record=null,prefill=null){
  if(action==='saveAdjust')return openSavingsCorrection(record.owner,record.method,record.reviewPending?record:null);
  if(FUND_ACTIONS.includes(action))return openFundForm(action,record,prefill);
  if(record&&LEGACY_FIN_ACTIONS.includes(record.action))return alert('這是由舊帳目移轉的歷史金流，原始金額及備註已保留。缺少成交股數或期初欠款，請另行登記目前持股／欠款，不要重複登記歷史付款。');
  if(isSyncing)return alert('正在同步帳本，請稍後再試。');
  const owners=registeredMoneyOwners();if(!owners.length)return alert('請先在管理頁新增使用者。');
  financeEdit=record;fEl('financeForm').reset();
  const fromDaily=currentLedgerName()==='日常帳本';const actions=record?[record.action]:isStockLedger()?STOCK_ACTIONS:currentLedgerName()===LOAN_LEDGER?['debtOpen','debtAdd','repay']:fromDaily?['buy','sell','repay','debtOpen']:[];
  if(!actions.includes(action))return alert('請切換至對應帳本新增交易。');
  fillFinanceOptions('financeAction',actions.map(a=>[a,FIN_ACTION_LABEL[a]]),action);fEl('financeAction').disabled=!!record;
  fEl('financeTitle').textContent=record?'編輯連動交易':'新增連動交易';
  const owner=record?.owner||prefill?.owner||'';fillFinanceOptions('financeOwner',[['',''],...moneyFormOwners(record?.owner).filter(v=>owners.includes(v)||v===record?.owner).map(v=>[v,v])],owner);fillFinanceOptions('financePayer',[['',''],...moneyFormOwners(record?.payer).filter(v=>owners.includes(v)||v===record?.payer).map(v=>[v,v])],record?.payer||prefill?.payer||owner);
  fEl('financeDate').max=formatDate(new Date());fEl('financeDate').value=record?.date||prefill?.date||selectedDateStr||formatDate(new Date());if(fVal('financeDate')>fEl('financeDate').max)fEl('financeDate').value=fEl('financeDate').max;
  fEl('financeMethod').value=record?.method||'銀行';
  fEl('financeCode').value=record?.stockCode||prefill?.stockCode||'';fEl('financeName').value=record?.stockName||prefill?.stockName||'';fEl('financeQty').value=record?.quantity||'';fEl('financePrice').value=record?.unitPrice??'';fEl('financeFee').value=record?.fee||0;fEl('financeTax').value=record?.tax||0;fEl('financeTotalCost').value=record?.amount??'';refreshStockCodes();
  fEl('financeDebtKind').value=record?.debtKind||prefill?.debtKind||'貸款';fEl('financeDebtName').value=record?.debtName||prefill?.debtName||'';fEl('financeLoanCategory').value=record?.loanCategory||prefill?.loanCategory||(record?.debtKind==='貸款'&&record.debtName?inferLoanCategory(record.debtName):'');fEl('financeAmount').value=record?.amount??prefill?.amount??'';fEl('financeCreditLimit').value=record?.creditLimit??'';fEl('financeMemo').value=record?.memo||'';
  updateFinanceForm();if(action==='repay'&&(record||prefill?.debtName))fillFinanceDebts(debtKey(record||prefill));financePreview();fEl('financeModal').style.display='flex';
}
window.openFinanceForm=openFinanceForm;
window.openFinanceFromDaily=function(action){if(fVal('expenseOperation')==='edit')return alert('既有一般明細不可直接轉為連動交易，請另行新增並核對。');const pre={owner:fVal('targetUser'),payer:fVal('user'),date:fVal('date'),method:['現金','銀行'].includes(fVal('payMethod'))?fVal('payMethod'):''};fEl('addModal').style.display='none';openFinanceForm(action,null,pre);};
function financeFormRecord(){
  const action=fVal('financeAction'),owner=fVal('financeOwner'),date=fVal('financeDate'),cash=CASH_ACTIONS.includes(action),stock=STOCK_ACTIONS.includes(action),id=financeEdit?.id||'fin_'+(globalThis.crypto?.randomUUID?.()||Date.now()+'_'+Math.random().toString(36).slice(2));
  if(!owner||!financeOwners().includes(owner)||!date||date>formatDate(new Date()))throw Error('請選擇持有人與有效日期。');
  const r={id,type:FINANCE_TYPE,ledgerName:stock?STOCK_LEDGER:LOAN_LEDGER,action,owner,date,payer:cash?fVal('financePayer'):owner,method:cash?fVal('financeMethod'):'銀行',memo:fVal('financeMemo').trim(),createdAt:financeEdit?.createdAt??Date.now(),isDeleted:false};
  if((!isMoneyOwner(owner)&&owner!==financeEdit?.owner)||(!isMoneyOwner(r.payer)&&r.payer!==financeEdit?.payer))throw Error('金錢交易僅限老婆與老公。');
  if(cash&&(!r.payer||r.payer==='共用'||!['銀行','現金'].includes(r.method)))throw Error('請選擇實際付款／收款人。');
  if(stock){r.stockCode=fVal('financeCode').trim().toUpperCase();if(action==='sell'){const max=sellLimits().get(r.stockCode)?.max||0;if(fNum('financeQty')>max||max<1)throw Error('賣出股數不得超過可賣股數 '+max+' 股。');}r.stockName=fVal('financeName').trim();r.quantity=fNum('financeQty');r.unitPrice=fNum('financePrice');r.fee=fNum('financeFee');r.tax=action==='sell'?fNum('financeTax'):0;if(action==='buy'&&!r.quantity&&!r.unitPrice&&fNum('financeTotalCost')>0){if(!r.stockCode||r.fee<0||r.fee>fNum('financeTotalCost'))throw Error('請填入股票代號及有效總成本。');r.quantity=0;r.unitPrice=0;r.amount=fRound(fNum('financeTotalCost'));r.costOnly=true;return r;}if(!r.stockCode||!Number.isInteger(r.quantity)||r.quantity<=0||!Number.isFinite(r.unitPrice)||r.unitPrice<=0||r.fee<0||r.tax<0||![r.fee,r.tax].every(Number.isFinite))throw Error('請填入股票代號、正確股數、成交價格及費用。');r.amount=fRound(r.quantity*r.unitPrice+(action==='sell'?-r.fee-r.tax:r.fee));if(!Number.isFinite(r.amount)||r.amount<=0)throw Error('交易淨額必須大於 0。');}
  else{r.debtKind=fVal('financeDebtKind');r.debtName=fVal('financeDebtName').trim();r.amount=fRound(fNum('financeAmount'));if(action==='repay'){const key=fVal('financeDebtSelect');if(!key)throw Error('請先在貸款帳本登記欠款，再選擇還款對象。');const [u,k,n]=JSON.parse(key);if(u!==owner||k!==r.debtKind)throw Error('欠款人或種類不一致。');r.debtName=n;}if(r.debtKind==='貸款'&&action!=='repay'){const category=fVal('financeLoanCategory');if(!LOAN_CATEGORIES.includes(category))throw Error('請選擇貸款分類。');r.loanCategory=category;/* 舊貸款名稱仍為連動識別，不因介面隱藏而改名。 */r.debtName=financeEdit?.debtKind==='貸款'&&financeEdit.debtName?financeEdit.debtName:category;}if(!r.debtName||!Number.isFinite(r.amount)||(r.amount<0||r.amount===0&&!(action==='debtOpen'&&r.debtKind==='信用卡')))throw Error(r.debtKind==='信用卡'?'請輸入信用卡名稱與正確金額。':'請選擇貸款分類並輸入正確金額。');if(action==='debtOpen'&&r.debtKind==='信用卡'&&fVal('financeCreditLimit')!==''){r.creditLimit=fNum('financeCreditLimit');if(!Number.isSafeInteger(r.creditLimit)||r.creditLimit<0)throw Error('請輸入非負整數信用額度。');}}
  return r;
}
async function latestFinanceRecords(){
    const meta=await readSyncMeta(),version=Number(meta.manageUpdatedAt||0);
    if(financeReadCache?.version===version)return financeReadCache.rows.slice();
    const k=getCacheKeys(currentLedgerName()),cached=safeLocalGetJson(k.manageData,null),ts=Number(localStorage.getItem(k.manageSync)||0);
    if(Array.isArray(cached)&&ts>0&&ts===version){financeReadCache={version,rows:cached.filter(r=>r.type===FINANCE_TYPE&&!r.isDeleted)};return financeReadCache.rows.slice();}
    const snap=await getDocs(query(collection(db,'manageData'),where('type','==',FINANCE_TYPE)));
    financeReadCache={version,rows:snap.docs.map(d=>d.data()).filter(r=>r.type===FINANCE_TYPE&&r.isDeleted!==true)};
    return financeReadCache.rows.slice();
}
async function commitFinanceRecord(r,remove=false){
  const remote=await latestFinanceRecords(),prior=remote.find(x=>x.id===r.id);if((remove||financeEdit?.id===r.id)&&(!prior||prior.updatedAt!==r.updatedAt&&prior.updatedAt!==(financeEdit?.updatedAt||0)))throw Error('這筆明細已被其他裝置修改或刪除，請重新整理後再操作。');
  if(r.action==='saveAdjust'&&!remove){
    validateSavingsCorrection(r);
    const same=remote.find(x=>x.action==='saveAdjust'&&x.reviewPending===true&&x.id!==r.id&&fundKey(x.owner,x.method)===fundKey(r.owner,r.method));
    if(same)throw Error('此帳戶已有待校正，請先至異常處理。');
    if(prior&&!prior.reviewPending)throw Error('已完成的存款校正請另建新校正，以保留歷史。');
    const base=fundTotals(remote).get(fundKey(r.owner,r.method))?.savings||0;
    if(fRound(r.correctionTarget-base)!==r.amount)throw Error('存款已更新，請返回重新校正。');
  }
  if(prior&&r.action==='debtOpen'&&r.debtKind==='信用卡'&&prior.includeInDaily!==undefined)r.includeInDaily=prior.includeInDaily;
  let next=remote.filter(x=>x.id!==r.id);if(!remove)next.push(r);
  if(prior&&!remove){
    const optional=makeOptionalLink(prior,r,remote,next);
    // An unlinked edit may be valid even if the full proposed linkage is not.
    if(!optional)financeTotals(next,true);
    const choice=await reviewChanges(prior,r,remote,next,financeDailyExpense(prior),financeDailyExpense(r),optional);
    if(!choice)return false;
    if(optional&&choice.link===false){r=optional.record;next=optional.after;}
    financeTotals(next,true);
    const latest=await latestFinanceRecords();
    const fingerprint=rows=>JSON.stringify(rows.map(x=>[x.id,x.updatedAt||0]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    if(fingerprint(latest)!==fingerprint(remote))throw Error('確認期間連動資料已更新，請重新同步後再編輯。');
  }
  financeTotals(next,true);
  const ts=getSyncTimestamp(),payload={...r,updatedAt:ts,isDeleted:remove};const daily=remove?null:financeDailyExpense(payload),batch=writeBatch(db);
  if(remove)batch.delete(doc(db,'manageData',r.id));else batch.set(doc(db,'manageData',r.id),payload);
  if(daily)batch.set(doc(db,'expenses',r.id),daily);else if(prior&&CASH_ACTIONS.includes(prior.action))batch.set(doc(db,'expenses',r.id),{id:r.id,ledgerName:'日常帳本',isDeleted:true,updatedAt:ts},{merge:true});
  batch.set(doc(db,'manageData',SYNC_META_DOC_ID),{id:SYNC_META_DOC_ID,type:SYNC_META_TYPE,manageUpdatedAt:ts,...((daily||prior&&CASH_ACTIONS.includes(prior.action))?{expenseUpdatedAt:ts}:{})},{merge:true});await batch.commit();
  rawManageList=rawManageList.filter(x=>x.type!==FINANCE_TYPE).concat(remote.filter(x=>x.id!==r.id),remove?[]:[payload]);
  if(currentLedgerName()==='日常帳本'){rawExpensesList=rawExpensesList.filter(x=>String(x.id)!==r.id);if(daily)rawExpensesList.push(daily);}
  // Patch the existing daily cache; keep its cursor so subsequent sync still checks for other devices' changes.
  if(currentLedgerName()!=='日常帳本'&&(daily||prior&&CASH_ACTIONS.includes(prior.action))){
      const c=cachedLedger('日常帳本');if(c.rows!==null){const rows=c.rows.filter(x=>String(x.id)!==r.id);if(daily)rows.push(daily);safeLocalSet(c.k.expData,rows);}
  }
  const previousFinanceVersion=financeReadCache?.version;
  const k=getCacheKeys(currentLedgerName()),cachedManagement=safeLocalGetJson(k.manageData,null),cacheWasCurrent=Array.isArray(cachedManagement)&&previousFinanceVersion>0&&Number(localStorage.getItem(k.manageSync)||0)===previousFinanceVersion;
  if(cacheWasCurrent)rawManageList=cachedManagement.filter(x=>x.type!==FINANCE_TYPE).concat(financeRecords());
  saveCurrentCache(currentLedgerName());
  financeReadCache={version:ts,rows:financeRecords()};
  if(cacheWasCurrent)saveSyncedArray(k.manageData,k.manageSync,rawManageList,ts);
  processAndRenderAll();return true;
}
async function saveFinanceForm(e){e.preventDefault();const btn=fEl('financeSave');if(btn.disabled)return;btn.disabled=true;try{const r=financeFormRecord();if(financeEdit)r.updatedAt=financeEdit.updatedAt;if(await commitFinanceRecord(r)===false)return;fEl('financeModal').style.display='none';financeEdit=null;alert('交易已儲存，依確認選擇更新相關帳本。');}catch(err){alert('無法儲存：'+err.message);}finally{btn.disabled=false;}}
async function deleteFinanceRecord(r){if(!confirm('刪除這筆連動交易？日常帳本的對應款項也會一併移除，持股、欠款或專款餘額將重新計算。'))return;try{financeEdit=null;await commitFinanceRecord(r,true);alert('連動交易已刪除。');}catch(err){alert('刪除失敗：'+err.message);}}
function renderFinancePanel(){
  const el=fEl('financePanel');if(!el||!isFinanceLedger())return;
  const cardPage=!isStockLedger()&&fEl('page-finance-extra').classList.contains('active');
  (cardPage?fEl('financeExtraMount'):fEl('page-finance-overview')).append(el);el.hidden=false;
  const {stocks,debts}=financeTotals(financeRecords()),sum=(arr,key)=>arr.reduce((a,b)=>a+b[key],0);let html='';
  if(isStockLedger()){
    const rows=[...stocks.values()].filter(x=>isMoneyOwner(x.owner)&&(x.quantity>0||x.cost>0));
    const owners=['老公','老婆'];
    html=owners.map(owner=>{const own=rows.filter(x=>x.owner===owner).sort((a,b)=>b.cost-a.cost||a.code.localeCompare(b.code));return `<section class="portfolio-owner"><div class="portfolio-head"><span>${fText(owner)}</span><strong>${fMoney(sum(own,'cost'))}</strong></div><div class="portfolio-list">${own.map(x=>`<article class="portfolio-item"><div class="portfolio-name"><span class="portfolio-code">${fText(x.code)}</span>${fText(x.name)}</div>${portfolioMetrics([['股數',x.quantity.toLocaleString('zh-TW')+' 股'],['均價',x.quantity&&!x.unknownCost?'$'+(x.cost/x.quantity).toLocaleString('zh-TW',{minimumFractionDigits:2,maximumFractionDigits:2}):'—'],['總價',fMoney(x.cost)]])}</article>`).join('')||'<div class="portfolio-empty">$0</div>'}</div></section>`;}).join('');el.innerHTML=html;return;
  }else{
    const kind=cardPage?'信用卡':'貸款',prefix=cardPage?'card':'loan';
    const rows=[...debts.values()].filter(x=>x.kind===kind&&isMoneyOwner(x.owner));
    const owners=moneyOwners();
    const metrics=(items)=>`<div class="debt-metrics${items.length===1?' debt-metrics-single':''}">${portfolioMetrics(items)}</div>`;
    const cardMetrics=(items,total=false)=>{
      const known=items.filter(x=>x.limit!=null);
      return metrics([[total?'總額度':'額度',fMoney(sum(known,'limit'))],[total?'總欠款':'欠款',fMoney(sum(items,'balance')),'#ad2455'],[total?'總可用':'可用',fMoney(sum(known,'limit')-sum(known,'balance')),'#333']]);
    };
    const renderItem=x=>`<article class="portfolio-item debt-item"><div class="debt-item-top"><div class="portfolio-name debt-name">${cardPage||x.name===(x.loanCategory||inferLoanCategory(x.name))?'':`<span class="portfolio-code">${fText(x.loanCategory||inferLoanCategory(x.name))}</span>`}<span>${fText(cardPage?(x.name.replace(/信用卡$/,'').trim()||x.name):x.name)}</span></div><div class="compact-actions debt-actions"><button type="button" class="finance-small-btn" data-${prefix}-adjust="${x.j}">校正</button></div></div>${cardPage?cardMetrics([x]):metrics([['未還款',fMoney(x.balance),'#ad2455']])}</article>`;
    html=(cardPage?`<section class="portfolio-owner portfolio-debt debt-summary"><div class="portfolio-head"><span>信用卡</span></div><div class="portfolio-list">${cardMetrics(rows,true)}</div></section>`:'')+owners.map((owner,i)=>{
      const own=rows.map((x,j)=>({...x,j})).filter(x=>x.owner===owner).sort((a,b)=>b.balance-a.balance||a.name.localeCompare(b.name));
      return `<section class="portfolio-owner portfolio-debt ${cardPage?'portfolio-credit':'portfolio-loan'}"><div class="portfolio-head"><span>${fText(owner)}</span><div class="loan-head-right"><strong class="v23-debt-money">${fMoney(sum(own,'balance'))}</strong><button type="button" class="finance-small-btn" data-${prefix}-owner="${i}">新增</button></div></div><div class="portfolio-list">${own.map(renderItem).join('')||'<div class="portfolio-empty">$0</div>'}</div></section>`;
    }).join('');
    el.innerHTML=html;
    el.querySelectorAll(`[data-${prefix}-owner]`).forEach(b=>b.onclick=()=>openFinanceForm('debtOpen',null,{owner:owners[Number(b.getAttribute(`data-${prefix}-owner`))],debtKind:kind}));
    el.querySelectorAll(`[data-${prefix}-adjust]`).forEach(b=>b.onclick=()=>openDebtCorrection(rows[Number(b.getAttribute(`data-${prefix}-adjust`))]));
    return;
  }
}

function initFinanceUI(){
  fEl('financeAction').onchange=updateFinanceForm;fEl('financeOwner').onchange=()=>{if(!fVal('financePayer')&&financeOwners().includes(fVal('financeOwner'))&&fVal('financeOwner')!=='共用')fEl('financePayer').value=fVal('financeOwner');updateFinanceForm();};fEl('financeDebtKind').onchange=updateFinanceForm;fEl('financeForm').addEventListener('input',financePreview);fEl('financeForm').onsubmit=lockLedgerWrite(saveFinanceForm);
  fEl('expenseForm').addEventListener('change',e=>{if(['payMethod','mainCategory','subCategory','user','targetUser'].includes(e.target.id)||e.target.name==='type')refreshDailyCardSelect();});
}

// 信用卡：以期初剩餘欠款為基準，後續刷卡、還款由連動主檔計算。
function creditInfo(owner){const cards=[...financeTotals(financeRecords()).debts.values()].filter(x=>x.kind==='信用卡'&&x.owner===owner);const knownAvailable=cards.reduce((a,x)=>a+cardDailyAvailable(x),0);return {cards,knownAvailable,label:fMoney(knownAvailable)};}
function creditCardsHtml(owner){return creditInfo(owner).cards.map(x=>`<div class="credit-line"><span>${fText(x.name)}｜欠款 ${fMoney(x.balance)}｜可用 ${fMoney(x.limit==null?0:x.limit-x.balance)}</span>${x.openId?` <button type="button" class="finance-small-btn" onclick="editCreditOpening('${fText(x.openId)}')">編輯</button>`:''}</div>`).join('');}
window.editCreditOpening=id=>{const r=financeRecordForExpense(id);if(r)openFinanceForm('debtOpen',r);};
function dailyCardMode(){if(fVal('mainCategory')===NON_EXPENSE_MAIN&&fVal('subCategory')==='繳信用卡')return 'repay';if(fVal('payMethod')==='信用卡'&&document.querySelector('#expenseForm select[name="type"]').value==='expense'&&fVal('mainCategory')!==NON_EXPENSE_MAIN)return 'cardSpend';return '';}
function refreshDailyCardSelect(selected){const mode=dailyCardMode(),el=fEl('dailyCardWrap');el.hidden=!mode;fEl('dailyCardSelect').required=!!mode;if(!mode){fEl('dailyCardSelect').value='';return;}const opts=[['','請選擇信用卡銀行']];for(const [key,x] of financeTotals(financeRecords()).debts){if(x.kind==='信用卡'&&x.openId&&(isMoneyOwner(x.owner)||(fVal('expenseOperation')==='edit'&&key===selected))&&(mode==='repay'||x.owner===fVal('user')&&(x.includeInDaily!==false||(fVal('expenseOperation')==='edit'&&key===debtKey(financeRecordForExpense(fVal('expenseId'))||{})))))opts.push([key,`${x.owner} · ${x.name}（欠 ${fMoney(x.balance)}）`]);}fillFinanceOptions('dailyCardSelect',opts,selected??fVal('dailyCardSelect'));fEl('dailyCardLabel').textContent=mode==='repay'?'要繳款的信用卡':'刷卡銀行';fEl('dailyCardNote').textContent=opts.length===1?'未登記信用卡':'';fEl('dailyCardNote').hidden=opts.length!==1;}

// ===== 專款保留：同一實際帳戶中的虛擬專款，不是消費，也不重複扣款 =====
function fundLedger(a){return a.startsWith('save')?STOCK_LEDGER:'日常帳本';}
function fundKey(owner,method){return JSON.stringify([owner,method]);}
function validateFund(r){if(!FUND_ACTIONS.includes(r.action)||!financeOwners().includes(r.owner)||r.owner==='共用'||(!financeOwners().includes(r.payer)||r.payer==='共用'||(!r.action.startsWith('save')&&r.payer!==r.owner))||!['銀行','現金'].includes(r.method)||!Number.isFinite(r.amount)||r.amount<=0||!/^\d{4}-\d{2}-\d{2}$/.test(r.date)||r.date>formatDate(new Date()))throw Error('請選擇有效資金所有人、帳戶、日期及正數金額。');}
function fundTotals(records,strict=false){const map=new Map();for(const r of [...records].filter(x=>FUND_ACTIONS.includes(x.action)&&!(x.action==='saveAdjust'&&x.reviewPending===true)).sort(financeSort)){const key=fundKey(r.owner,r.method),x=map.get(key)||{owner:r.owner,method:r.method,savings:0,rent:0};if(r.action==='saveDeposit'||r.action==='saveAdjust')x.savings=fRound(x.savings+r.amount);else if(r.action==='saveWithdraw')x.savings=fRound(x.savings-r.amount);else if(r.action==='rentReserve')x.rent=fRound(x.rent+r.amount);else if(r.action==='rentRelease')x.rent=fRound(x.rent-r.amount);else if(r.action==='rentPay')x.rent=fRound(Math.max(0,x.rent-r.amount));if(strict&&(x.savings<0||x.rent<0))throw Error(`${r.owner} ${r.method} ${r.date}：取出或解除金額超過專款餘額，請先核對後續紀錄。`);map.set(key,x);}return map;}
let fundEdit=null;
function openFundForm(action,record=null,prefill=null){if(isSyncing||pendingLedgerWrites)return alert('資料同步中，請稍後操作。');const owners=registeredMoneyOwners();if(!owners.length)return alert('請先新增使用者。');fundEdit=record;const allowed=record?[record.action]:isStockLedger()?['saveWithdraw']:action==='rentRelease'?['rentRelease']:FUND_ACTIONS.filter(a=>a!=='rentRelease'&&a!=='saveAdjust');fillFinanceOptions('fundAction',allowed.map(a=>[a,FIN_ACTION_LABEL[a]]),action);fEl('fundAction').disabled=!!record;const owner=record?.owner||(action.startsWith('rent')?'老婆':prefill?.owner||prefill?.payer||'');fillFinanceOptions('fundOwner',[['',''],...moneyFormOwners(record?.owner).filter(x=>owners.includes(x)||x===record?.owner).map(x=>[x,x])],owner);fillFinanceOptions('fundPayer',[['',''],...moneyFormOwners(record?.payer).filter(x=>owners.includes(x)||x===record?.payer).map(x=>[x,x])],record?.payer||prefill?.payer||owner);const targets=financeOwners().map(x=>[x,x]);if(record?.dailyTarget&&!targets.some(x=>x[0]===record.dailyTarget))targets.push([record.dailyTarget,record.dailyTarget]);fillFinanceOptions('fundTarget',targets,record?.dailyTarget||prefill?.owner||owner);fEl('fundMethod').value=record?.method||(action==='rentReserve'||action==='rentPay'?'現金':prefill?.method||'');fEl('fundOwner').disabled=!record&&action.startsWith('rent');fEl('fundDate').max=formatDate(new Date());fEl('fundDate').value=record?.date||prefill?.date||formatDate(new Date());fEl('fundAmount').value=record?.amount??'';fEl('fundMemo').value=record?.memo||'';fEl('fundTitle').textContent=record?'編輯資金紀錄':'新增資金紀錄';refreshFundPreview();fEl('fundModal').style.display='flex';}
function refreshFundPreview(){const a=fVal('fundAction'),owner=fVal('fundOwner'),method=fVal('fundMethod'),amount=fNum('fundAmount'),x=fundTotals(financeRecords().filter(r=>r.id!==fundEdit?.id)).get(fundKey(owner,method))||{savings:0,rent:0};fEl('fundTargetWrap').hidden=a!=='rentPay';fEl('fundPayerWrap').hidden=!a.startsWith('save');fEl('fundPayer').required=a.startsWith('save');fEl('fundPayerLabel').textContent=a==='saveWithdraw'?'收款人':'付款人';const saving=a.startsWith('save'),ow=fEl('fundOwnerWrap'),pw=fEl('fundPayerWrap');fEl('fundOwnerLabel').textContent=a==='saveWithdraw'?'付款人':'收款人';ow.parentElement.hidden=!saving;ow.hidden=!saving;if(saving){if(a==='saveDeposit'&&ow.previousElementSibling!==pw)ow.parentElement.insertBefore(pw,ow);if(a==='saveWithdraw'&&pw.previousElementSibling!==ow)ow.parentElement.insertBefore(ow,pw);}else if(!fundEdit)fEl('fundOwner').value='老婆';let text=a==='saveDeposit'?'存款增加、日常可用資金減少，不計入消費。':a==='saveWithdraw'?'存款減少、日常可用資金增加，不計入收入。':a==='rentReserve'?'鎖住房租，不計入消費、不增加存款。':a==='rentRelease'?'解除保留，回到日常可用資金，不計入收入。':`實際租金計入固定支出；依交易日期優先使用預留，剩餘預留不自動解除。`;fEl('fundPreview').textContent=a.startsWith('save')?`存款 ${fMoney(x.savings)}`:`預留 ${fMoney(x.rent)}`;}
async function saveFund(e){e.preventDefault();const btn=fEl('fundSave');if(btn.disabled)return;btn.disabled=true;try{const action=fVal('fundAction'),owner=fVal('fundOwner'),method=fVal('fundMethod'),amount=fNum('fundAmount'),date=fVal('fundDate'),r={id:fundEdit?.id||'fin_'+(globalThis.crypto?.randomUUID?.()||Date.now()+'_'+Math.random().toString(36).slice(2)),type:FINANCE_TYPE,ledgerName:fundLedger(action),action,owner,payer:action.startsWith('save')?fVal('fundPayer'):owner,method,amount,date,memo:fVal('fundMemo'),dailyTarget:action==='rentPay'?fVal('fundTarget'):owner,dailyProject:fundEdit?.dailyProject||'',dailyRepaid:!!fundEdit?.dailyRepaid,createdAt:fundEdit?.createdAt??Date.now(),updatedAt:fundEdit?.updatedAt||0,isDeleted:false};if((!isMoneyOwner(r.owner)&&r.owner!==fundEdit?.owner)||(!isMoneyOwner(r.payer)&&r.payer!==fundEdit?.payer))throw Error('金錢交易僅限老婆與老公。');validateFund(r);if(currentLedgerName()==='日常帳本'&&['saveDeposit','rentReserve'].includes(action)){const b=window.getUserBalance(r.payer);const old=fundEdit?.payer===r.payer&&fundEdit?.method===method&&fundEdit?.action===action?fundEdit.amount:0;if(amount>b[method==='銀行'?'bank':'cash']+old)throw Error('預留／存入金額超過目前日常可用資金，請核對帳戶。');}financeEdit=fundEdit;try{if(await commitFinanceRecord(r)===false)return;}finally{financeEdit=null;}fEl('fundModal').style.display='none';fundEdit=null;alert('資金紀錄已同步。');}catch(err){alert('無法儲存：'+err.message);}finally{btn.disabled=false;}}
function renderFundPanel(){
 const el=fEl('fundPanel'),stock=isStockLedger();el.hidden=!stock;fEl('dailyRentSnapshot').hidden=true;if(!stock)return;
 const owners=moneyOwners();
 const rows=fundsOverviewData(owners,financeRecords(),window.getUserBalance,STOCK_LEDGER).map(r=>({...r,items:r.items.filter(x=>x.label==='銀行'||x.label==='現金').sort((a,b)=>['銀行','現金'].indexOf(a.label)-['銀行','現金'].indexOf(b.label))}));
 const card=(r,i,all=false)=>`<div class="fund-owner-card${all?' fund-all-card':''}"><div class="fund-owner-head"><strong>${fText(r.owner)}</strong><div class="fund-owner-total"><span>總共</span><strong>${fMoney(fundOverviewTotal(r).value)}</strong></div>${all?'':`<button type="button" class="finance-small-btn" data-saving-adjust="${i}">校正</button>`}</div><div class="fund-owner-grid" style="--fund-cols:2">${r.items.map(x=>`<div><span>${fText(x.label)}</span><strong>${fText(fundOverviewValue(x))}</strong></div>`).join('')}</div></div>`;
 el.innerHTML=`<h3 class="section-title">不可動用存款</h3>`+card(aggregateFundsRows(rows),-1,true)+rows.map((r,i)=>card(r,i)).join('');
 el.querySelectorAll('[data-saving-adjust]').forEach(b=>b.onclick=()=>openSavingsCorrection(rows[Number(b.dataset.savingAdjust)].owner));
}
fEl('fundOwner').addEventListener('change',()=>{if(!fVal('fundPayer'))fEl('fundPayer').value=fVal('fundOwner');});
fEl('fundForm').addEventListener('input',refreshFundPreview);fEl('fundForm').addEventListener('change',refreshFundPreview);fEl('fundForm').onsubmit=lockLedgerWrite(saveFund);

// 存款帳本的明細不再依日曆篩選。沿用原有連動交易的編輯與刪除入口。
function stockHistoryRows(expenses){
  return [...expenses].sort((a,b)=>String(b.date||'').localeCompare(String(a.date||'')) || Number(b.createdAt||b.updatedAt||0)-Number(a.createdAt||a.updatedAt||0) || String(b.id).localeCompare(String(a.id)));
}
function renderStockHistory(){
  const list=fEl('expenseList'),rows=stockHistoryRows(validExpenseData.filter(e=>isMoneyOwner(financeRecordForExpense(e.financeId||e.id)?.owner||e.targetUser||e.user)&&!LEGACY_FIN_ACTIONS.includes(e.financeAction||financeRecordForExpense(e.financeId||e.id)?.action))),records=new Map(financeRecords().map(r=>[String(r.id),r]));
  fEl('dailyDetailTitle').textContent='交易明細';
  list.innerHTML=rows.map((e,i)=>{
    const r=records.get(String(e.financeId||e.id)),action=r?.action||e.financeAction||'',owner=r?.owner||e.targetUser||e.user||'',code=r?.stockCode||e.stockCode||'',name=r?.stockName||e.stockName||'';
    const label=({buy:'買進',sell:'賣出',stockOpen:'期初',saveDeposit:'存入存款',saveWithdraw:'取出存款',legacyStockOut:'股票支出',legacyStockIn:'股票收入'})[action]||e.subCategory||'明細';
    const title=[code,name].filter(Boolean).join(' ')||label;
    const qty=Number(r?.quantity||e.quantity||0),amount=Number(e.amount)||0,editable=!LEGACY_FIN_ACTIONS.includes(action);
    const amtColor=amount===0?'#555':action==='stockOpen'||action==='saveAdjust'?(amount<0?'#c62828':'#16803c'):e.type==='收入'?'#16803c':'#c62828';
    const detail=[fText(owner),title===label?'':fText(label),qty?`${qty.toLocaleString()} 股`:''].filter(Boolean).join(' · ');
    return `<article class="stock-history-row"><div class="stock-history-top"><strong>${fText(title)}</strong><strong class="stock-history-amount" style="color:${amtColor}">${fMoney(amount)}</strong></div><div class="stock-history-bottom"><div class="stock-history-meta"><time>${fText(e.date||'')}</time><span>${detail}</span></div><div class="compact-actions stock-history-actions">${editable?`<button type="button" class="finance-small-btn" data-stock-edit="${i}">${action==='saveAdjust'?'校正':'編輯'}</button>`:''}${action==='saveAdjust'?'':`<button type="button" class="finance-small-btn" data-stock-delete="${i}">刪除</button>`}</div></div></article>`;
  }).join('')||'<div class="empty-state">尚無明細</div>';
  list.querySelectorAll('[data-stock-edit]').forEach(b=>b.onclick=()=>window.editExpense(rows[Number(b.dataset.stockEdit)].id));
  list.querySelectorAll('[data-stock-delete]').forEach(b=>b.onclick=()=>window.deleteExpense(rows[Number(b.dataset.stockDelete)].id));
}
function portfolioMetrics(items){return `<div class="portfolio-metrics">${items.map(([label,value,color])=>`<div><span>${label}</span><strong${/欠款|未還款/.test(label)?' class="v23-debt-money"':color?' style="color:'+color+'"':''}>${value}</strong></div>`).join('')}</div>`;}
function stockProfitGroups(stocks,owners){
  const rows=[...stocks.values()];
  const names=['老公','老婆'];
  return names.map(owner=>{const own=rows.filter(x=>x.owner===owner&&(x.saleCount>0||x.quantity>0||x.cost>0)).sort((a,b)=>b.sold-a.sold||b.cost-a.cost||a.code.localeCompare(b.code));return {owner,rows:own,total:own.reduce((sum,x)=>sum+x.realized,0),sold:own.reduce((sum,x)=>sum+x.sold,0)};});
}
function portfolioProfitMetrics(profit,sold){const cost=sold-profit,color=n=>n<0?'#d32f2f':n>0?'#00865a':'#555',signed=(n,v)=>(n>0?'+':'')+v;return portfolioMetrics([['賣出損益',signed(profit,fMoney(profit)),color(profit)],['報酬率',cost>0?signed(profit,(profit/cost*100).toFixed(2)+'%'):'0%',color(profit)],['賣出金額',fMoney(sold)]]);}
function renderFinanceInsights(){
  const el=fEl('financeInsights');if(!isFinanceLedger())return;
  const rec=financeRecords(),{stocks,debts}=financeTotals(rec);
  if(isStockLedger()){
    const groups=stockProfitGroups(stocks,financeOwners());
    el.innerHTML=groups.map(g=>`<section class="portfolio-owner portfolio-profit"><div class="portfolio-head"><span>${fText(g.owner)}</span></div><div class="portfolio-group-metrics">${portfolioProfitMetrics(g.total,g.sold)}</div><div class="portfolio-list">${g.rows.map(x=>`<article class="portfolio-item"><div class="portfolio-name"><span class="portfolio-code">${fText(x.code)}</span>${fText(x.name)}</div>${portfolioProfitMetrics(x.realized,x.sold)}</article>`).join('')||'<div class="portfolio-empty">$0</div>'}</div></section>`).join('');
  }else{
    const rows=rec.filter(r=>isMoneyOwner(r.owner)&&['repay','legacyLoanRepay','legacyCardRepay'].includes(r.action)).sort((a,b)=>financeSort(b,a));
    el.innerHTML=`<h3 class="section-title">還款紀錄</h3>`+(rows.map((r,i)=>`<div class="finance-account"><div class="finance-account-top"><span>${fText(r.owner)} · ${fText(r.debtName||(r.action==='legacyCardRepay'?'信用卡':'貸款'))}</span><strong>${fMoney(r.amount)}</strong></div><div class="repay-record-bottom"><span>${fText(r.date)}</span>${r.action==='repay'?`<button type="button" class="finance-small-btn" data-repay-edit="${i}">編輯</button>`:''}</div></div>`).join('')||'<div class="empty-state">尚無還款紀錄</div>');
    el.querySelectorAll('[data-repay-edit]').forEach(b=>b.onclick=()=>openFinanceForm('repay',rows[Number(b.dataset.repayEdit)]));
  }
}

// 每個帳本專用的資金概況：以資金所有人分組，不改動任何明細或資料庫名稱。
function fundsOverviewData(owners, records, getBalance, mode){
  const {stocks,debts}=financeTotals(records),funds=[...fundTotals(records).values()];
  return owners.map(owner=>{
    if(mode!==STOCK_LEDGER&&mode!==LOAN_LEDGER){
      const b=getBalance(owner),cards=[...debts.values()].filter(x=>x.kind==='信用卡'&&x.owner===owner),active=cards.filter(x=>x.includeInDaily!==false),known=active.filter(x=>x.limit!=null),credit=active.reduce((a,x)=>a+cardDailyAvailable(x),0),complete=known.length===active.length;
      return {owner,items:[{label:'信用卡',value:credit,known:known.length>0||!active.length,complete,missing:active.length?'額度未設定':'未登記'},{label:'現金',value:b.cash,known:true,complete:true},{label:'銀行',value:b.bank,known:true,complete:true}],cashTotal:b.cash+b.bank,rent:funds.filter(x=>x.owner===owner).reduce((a,x)=>a+x.rent,0)};
    }
    if(mode===STOCK_LEDGER){const cash=funds.filter(x=>x.owner===owner&&x.method==='現金').reduce((a,x)=>a+x.savings,0),bank=funds.filter(x=>x.owner===owner&&x.method==='銀行').reduce((a,x)=>a+x.savings,0),cost=[...stocks.values()].filter(x=>x.owner===owner).reduce((a,x)=>a+x.cost,0);return {owner,items:[{label:'現金',value:cash,known:true,complete:true},{label:'銀行',value:bank,known:true,complete:true},{label:'股票',value:cost,known:true,complete:true}]};}
    const loans=[...debts.values()].filter(x=>x.owner===owner&&x.kind==='貸款');
    const cards=[...debts.values()].filter(x=>x.owner===owner&&x.kind==='信用卡');
    const items=LOAN_CATEGORIES.filter(k=>k!=='其他貸款'||loans.some(x=>(x.loanCategory||inferLoanCategory(x.name))===k)).map(k=>{const matches=loans.filter(x=>(x.loanCategory||inferLoanCategory(x.name))===k);return {label:k,value:matches.reduce((a,x)=>a+x.balance,0),known:matches.length>0,complete:matches.length>0,missing:'未登記'};});
    items.push({label:'信用卡',value:cards.reduce((a,x)=>a+x.balance,0),known:true,complete:true});
    return {owner,items};
  });
}
function aggregateFundsRows(rows){
  const labels=[...new Set(rows.flatMap(r=>r.items.map(x=>x.label)))];
  return {owner:'所有人總共',items:labels.map(label=>{
    const matches=rows.flatMap(r=>r.items.filter(x=>x.label===label));
    return {label,value:matches.reduce((a,x)=>a+(x.known?x.value:0),0),known:matches.some(x=>x.known),complete:matches.every(x=>x.complete),missing:label==='信用卡'&&matches.some(x=>x.missing==='額度未設定')?'額度未設定':'未登記'};
  }),cashTotal:rows.reduce((a,r)=>a+(r.cashTotal||0),0),rent:rows.reduce((a,r)=>a+(r.rent||0),0)};
}
function fundOverviewValue(x){return fMoney(x.value||0);}
function fundOverviewTotal(r){
  const known=r.items.filter(x=>x.known),complete=r.items.every(x=>x.complete);
  return {value:known.reduce((a,x)=>a+x.value,0),known:known.length>0,complete};
}
const expandedDailyCreditOwners=new Set();
function renderFundsOverview(){
  const el=fEl('fundsOverview');if(!el)return;
  const mode=currentLedgerName(),daily=mode==='日常帳本',owners=moneyOwners();
  const rows=fundsOverviewData(owners,financeRecords(),window.getUserBalance,mode);
  const cardSettings=daily?[...financeTotals(financeRecords()).debts.values()].filter(x=>x.kind==='信用卡'&&isMoneyOwner(x.owner)&&x.openId):[];
  const cardSettingsHtml=owner=>cardSettings.map((x,i)=>x.owner===owner?`<label class="daily-card-setting"><span>${fText(x.name)}<small>${x.includeInDaily===false?'僅還款':`可用 ${fMoney(x.limit==null?0:x.limit-x.balance)}`}</small></span><span class="daily-card-check"><input type="checkbox" data-card-include="${i}" ${x.includeInDaily!==false?'checked':''}>計入日常資金</span></label>`:'').join('');
  const note=mode===STOCK_LEDGER?'現金為不可動用存款；股票以持有成本計算，不含預留房租。':mode===LOAN_LEDGER?'顯示貸款與信用卡剩餘欠款。':'總共包含信用卡可用額度、現金及銀行；信用額度不是自有資金。現金及銀行已扣除不可動用存款與預留房租。';
  const renderRow=(r,i,all=false)=>{
    const total=fundOverviewTotal(r),totalLabel='總共';
    const canExpand=daily&&!all&&cardSettings.some(x=>x.owner===r.owner),expanded=canExpand&&expandedDailyCreditOwners.has(r.owner);
    const panelId=`daily-credit-details-${i}`;
    const renderItem=x=>canExpand&&x.label==='信用卡'?`<div class="daily-credit-tile"><button type="button" class="daily-credit-toggle" data-credit-toggle="${i}" aria-expanded="${expanded}" aria-controls="${panelId}" aria-label="${fText(r.owner)}信用卡明細"><span class="daily-credit-title">信用卡<span class="daily-credit-arrow" aria-hidden="true">${expanded?'▴':'▾'}</span></span><strong>${fText(fundOverviewValue(x))}</strong></button></div>`:`<div><span>${fText(x.label)}</span><strong>${fText(fundOverviewValue(x))}</strong></div>`;
    return `<div class="fund-owner-card${all?' fund-all-card':''}"><div class="fund-owner-head"><strong>${fText(r.owner)}</strong><div class="fund-owner-total"><span>${totalLabel}</span><strong>${fMoney(total.value)}</strong></div>${!all?`<button type="button" class="finance-small-btn" data-adjust-owner="${i}">校正</button>`:''}</div><div class="fund-owner-grid" style="--fund-cols:${mode===LOAN_LEDGER?2:r.items.length===2?2:3}">${r.items.map(renderItem).join('')}</div>${canExpand?`<div id="${panelId}" class="daily-credit-details" ${expanded?'':'hidden'}>${cardSettingsHtml(r.owner)}</div>`:''}${daily&&!all&&r.owner==='老婆'?`<div class="fund-rent-row"><span>房租預留</span><strong>${fMoney(r.rent||0)}</strong>${!all?`<button type="button" class="finance-small-btn" data-rent-owner="${i}" ${r.rent>0?'':'disabled'}>解除</button>`:''}</div>`:''}</div>`;
  };
  el.innerHTML=`<h3 class="section-title">${fText(ledgerDisplayName(mode))} · 資金狀況</h3>`+(rows.length?renderRow(aggregateFundsRows(rows),-1,true)+rows.map((r,i)=>renderRow(r,i)).join(''):'<div class="empty-state">請先在設定新增老婆及老公使用者</div>');
  el.querySelectorAll('[data-credit-toggle]').forEach(b=>b.onclick=()=>{
    const r=rows[Number(b.dataset.creditToggle)],panel=fEl(b.getAttribute('aria-controls'));if(!r||!panel)return;
    const show=panel.hidden;panel.hidden=!show;b.setAttribute('aria-expanded',String(show));b.querySelector('.daily-credit-arrow').textContent=show?'▴':'▾';
    if(show)expandedDailyCreditOwners.add(r.owner);else expandedDailyCreditOwners.delete(r.owner);
    v23Schedule();
  });
  el.querySelectorAll('[data-card-include]').forEach(b=>b.onchange=async()=>{const x=cardSettings[Number(b.dataset.cardInclude)],desired=b.checked;if(isSyncing||pendingLedgerWrites){b.checked=!desired;return alert('資料同步中，請稍後操作。');}b.disabled=true;try{await saveCardDailyFlag(x,desired);}catch(err){b.checked=!desired;alert('設定失敗：'+err.message);}finally{b.disabled=false;}});
  el.querySelectorAll('[data-adjust-owner]').forEach(b=>b.onclick=()=>{const owner=rows[Number(b.dataset.adjustOwner)].owner;if(mode===STOCK_LEDGER)openSavingsCorrection(owner);else if(mode===LOAN_LEDGER)openOverviewDebtChoice(owner);else window.openAdjustBalanceModal(owner);});
  el.querySelectorAll('[data-rent-owner]').forEach(b=>b.onclick=()=>{const owner=rows[Number(b.dataset.rentOwner)].owner;const accounts=[...fundTotals(financeRecords()).values()].filter(x=>x.owner===owner&&x.rent>0);if(accounts.length)openFundForm('rentRelease',null,{owner,method:accounts[0].method});});
}

// A card's funding flag belongs to its opening record; no extra collection or cash mirror.
const saveCardDailyFlag=lockLedgerWrite(async (card,include)=>{
 const remote=await latestFinanceRecords(),old=remote.find(x=>x.id===card.openId);
 if(!old||old.action!=='debtOpen'||old.debtKind!=='信用卡'||!isMoneyOwner(old.owner)||debtKey(old)!==JSON.stringify([card.owner,card.kind,card.name]))throw Error('信用卡已更新，請先同步。');
 if((old.includeInDaily!==false)===include){renderFundsOverview();return;}
 const ts=getSyncTimestamp(),payload={...old,includeInDaily:include,updatedAt:ts},batch=writeBatch(db);
 batch.set(doc(db,'manageData',old.id),{includeInDaily:include,updatedAt:ts},{merge:true});
 batch.set(doc(db,'manageData',SYNC_META_DOC_ID),{id:SYNC_META_DOC_ID,type:SYNC_META_TYPE,manageUpdatedAt:ts},{merge:true});await batch.commit();
 const previousVersion=financeReadCache?.version,k=getCacheKeys(currentLedgerName()),cached=safeLocalGetJson(k.manageData,null),cacheCurrent=Array.isArray(cached)&&previousVersion>0&&Number(localStorage.getItem(k.manageSync)||0)===previousVersion;
 rawManageList=(cacheCurrent?cached:rawManageList).filter(x=>x.type!==FINANCE_TYPE).concat(remote.map(x=>x.id===old.id?payload:x));
 saveCurrentCache(currentLedgerName());financeReadCache={version:ts,rows:financeRecords()};if(cacheCurrent)saveSyncedArray(k.manageData,k.manageSync,rawManageList,ts);processAndRenderAll();
});

// 單一新增／編輯視窗；原有三種儲存處理器與資料格式保持相容。
function initUnifiedEntryOld(){
  const ids=['addModal','financeModal','fundModal'],shell=fEl('entryShell'),dialog=fEl('entryDialog'),body=fEl('entryBody'),kind=fEl('entryKind'),prev=fEl('entryPrev'),next=fEl('entryNext');
  const panels=ids.map(fEl);let active=null,pages=[],page=0,scheduled=false;
  const panel=()=>panels.find(x=>x.style.display==='flex');
  const form=()=>active?.querySelector('form');
  function action(){return active?.id==='addModal'?'daily':active?.id==='fundModal'?fVal('fundAction'):fVal('financeAction');}
  function editing(){return active?.id==='addModal'?fVal('expenseOperation')==='edit':active?.id==='fundModal'?!!fundEdit:!!financeEdit;}
  function options(){const a=action();if(editing()||a==='rentRelease')return [a];if(currentLedgerName()==='日常帳本')return ['daily','saveDeposit','saveWithdraw','rentReserve','rentPay','buy','sell','repay','debtOpen'];if(isStockLedger())return ['buy','sell','stockOpen','saveWithdraw'];return ['debtOpen','debtAdd','repay'];}
  function updateViewport(){const vv=window.visualViewport;const height=vv?.height||window.innerHeight;const top=vv?.offsetTop||0;shell.style.setProperty('--entry-vh',`${height}px`);shell.style.setProperty('--entry-top',`${top}px`);}
  function collectUnits(f){const units=[];for(const el of f.children){if(el.matches('input[type=hidden],button[type=submit]')||el.contains(fEl('financeAction'))||el.contains(fEl('fundAction'))||el.hidden)continue;if(el.id==='financeStockFields'||el.id==='financeDebtFields'){for(const x of el.children)if(!x.hidden)units.push(x);}else units.push(el);}return units;}
  function fields(unit){return [...unit.querySelectorAll('input,select,textarea')].filter(x=>x.willValidate&&!x.closest('[hidden]'));}
  function renderPage(){pages.forEach((list,i)=>list.forEach(el=>el.classList.toggle('entry-off',i!==page)));fEl('entryStep').textContent=pages.length>1?`${page+1}/${pages.length}`:'';prev.hidden=page===0;next.textContent=page===pages.length-1?'儲存':'下一步';}
  function paginate(reset=false){if(!active||shell.hidden)return;const f=form();if(!f)return;const focused=document.activeElement,anchor=reset?null:pages[page]?.find(x=>x.contains(focused))||pages[page]?.[0];
    f.querySelectorAll('.entry-off').forEach(x=>x.classList.remove('entry-off'));const units=collectUnits(f);units.forEach(x=>x.classList.add('entry-unit'));
    const available=Math.max(45,body.clientHeight-2);const result=[];let list=[],used=0;
    for(const el of units){const height=Math.ceil(el.getBoundingClientRect().height)+4;if(list.length&&used+height>available){result.push(list);list=[];used=0;}list.push(el);used+=height;}if(list.length||!result.length)result.push(list);pages=result;
    const found=anchor?pages.findIndex(list=>list.includes(anchor)):-1;page=reset?0:found>=0?found:Math.min(page,pages.length-1);renderPage();
  }
  function schedule(reset=false){if(reset){page=0;pages=[];}if(scheduled)return;scheduled=true;requestAnimationFrame(()=>{scheduled=false;paginate(reset);});}
  function refresh(){const p=panel();if(!p){active=null;shell.hidden=true;document.body.classList.remove('entry-open');return;}const changed=p!==active;active=p;shell.hidden=false;document.body.classList.add('entry-open');updateViewport();fEl('entryTitle').textContent=editing()?'編輯':'新增資金紀錄';const a=action();fillFinanceOptions('entryKind',options().map(v=>[v,v==='daily'?'一般記帳':FIN_ACTION_LABEL[v]]),a);kind.disabled=editing()||a==='rentRelease';schedule(changed);}
  // 保留原有開啟／關閉方式，統一由同一個外框顯示。
  const observer=new MutationObserver(refresh);panels.forEach(p=>observer.observe(p,{attributes:true,attributeFilter:['style']}));
  const close=()=>{if(pendingLedgerWrites)return;panels.forEach(x=>x.style.display='none');refresh();};fEl('entryBack').onclick=close;
  kind.onchange=()=>{if(!active||editing()||pendingLedgerWrites)return;const a=kind.value;const date=active.id==='addModal'?fVal('date'):active.id==='fundModal'?fVal('fundDate'):fVal('financeDate');const payer=active.id==='addModal'?fVal('user'):active.id==='fundModal'?fVal('fundPayer'):fVal('financePayer');const owner=active.id==='addModal'?fVal('targetUser'):active.id==='fundModal'?fVal('fundOwner'):fVal('financeOwner');const method=active.id==='addModal'?fVal('payMethod'):active.id==='fundModal'?fVal('fundMethod'):fVal('financeMethod');const pre={date,payer,owner,method:['銀行','現金'].includes(method)?method:''};
    const old=active;if(a==='daily'){window.openDailyEntry();if(date)fEl('date').value=date;}else openFinanceForm(a,null,pre);const dest=a==='daily'?fEl('addModal'):FUND_ACTIONS.includes(a)?fEl('fundModal'):fEl('financeModal');if(dest.style.display==='flex'){panels.filter(x=>x!==dest).forEach(x=>x.style.display='none');active=null;refresh();}else{old.style.display='flex';refresh();}
  };
  // 隱藏的欄位不參與驗證；每一頁先驗證，再跳到下一頁。
  function invalid(list){for(const el of list)for(const x of fields(el))if(!x.checkValidity())return x;return null;}
  function showInvalid(x){const i=pages.findIndex(list=>list.some(el=>el.contains(x)));if(i>=0){page=i;renderPage();}x.reportValidity();}
  function advance(){if(!active||pendingLedgerWrites||isSyncing)return;const bad=invalid(pages[page]||[]);if(bad){showInvalid(bad);return;}if(page<pages.length-1){page++;renderPage();return;}const all=invalid(pages.flat());if(all){showInvalid(all);return;}const f=form();f.noValidate=true;f.requestSubmit();}
  next.onclick=advance;prev.onclick=()=>{if(page>0&&!pendingLedgerWrites){page--;renderPage();}};
  body.addEventListener('change',()=>schedule());body.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.tagName==='INPUT'&&e.target.type!=='checkbox'){e.preventDefault();advance();}});
  const resize=()=>{updateViewport();schedule();};window.addEventListener('resize',resize);window.visualViewport?.addEventListener('resize',resize);window.visualViewport?.addEventListener('scroll',resize);
  refresh();
}

const DEMO_FLOW_CATS={"支出": {"固定支出": ["健保", "勞保", "房租", "所得稅", "網路", "貸款", "電話費"], "飲食": ["外送", "外食", "食材"], "交通": ["停車費", "加油", "洗車", "計程車", "車子用品", "通行費"], "居家生活": ["打掃", "日常用品", "洗衣服"], "非定期必要支出": ["保養車", "修車", "家具"], "寵物": ["家電", "用品", "貓砂", "醫院", "飼料"], "醫療": ["中醫", "國術館", "婦產科", "耳鼻喉科", "藥"], "美容保養": ["SPA", "保養品", "做臉", "化妝品", "抽脂按摩", "按摩", "瘦瘦針", "美甲", "美白", "頭皮管理", "髮型"], "運動健身": ["教練課"], "娛樂休閒": ["周邊", "地偶", "按摩", "旅館", "樂透", "玩具", "約會", "約會（一日行程）", "遊戲", "門票"], "個人購物": ["3C用品", "外出購物（實體）", "改衣服", "約會用品", "衣服", "集運", "鞋子"], "訂閱": ["MEGA", "Uber", "YT", "discord", "food panda", "gemini", "twitch", "淘寶", "瑟瑟", "蝦皮", "逼哩逼哩"], "其他服務": ["國外交易手續費（莫名其妙）", "廣告費", "手續費", "攝影師", "租賃", "繪圖委託"], "*非支出*": ["結帳", "繳信用卡"]}, "收入": {"飲食": ["外食"], "居家生活": ["日常用品"], "娛樂休閒": ["約會"], "收入": ["存錢", "糖果把拔", "約會", "股票", "薪水"], "*非支出*": ["結帳"]}};

const demoOriginalDropdown=window.updateFormDropdowns, demoOriginalSub=window.updateFormSubCategory;
let demoQuickMode="";
function demoCategoryAllowed(main,sub){const f=fEl('expenseForm');if(fVal('expenseOperation')==='edit'||currentLedgerName()!=='日常帳本')return true;if(main===NON_EXPENSE_MAIN||main==='結帳'||(main==='固定支出'&&sub==='貸款'))return false;const t=f.querySelector('[name=type]').value==='income'?'收入':'支出';const cfg=DEMO_FLOW_CATS[t];const saved=rawManageList.filter(x=>x.name===(sub===undefined?main:sub)&&(sub===undefined?x.type==='大分類':x.type==='小分類'&&x.parentName===main)&&x.flowType);if(saved.length)return saved.some(x=>x.flowType===t);if(sub===undefined&&rawManageList.some(x=>x.type==='小分類'&&x.parentName===main&&x.flowType===t))return true;if(sub!==undefined){const all=[...(DEMO_FLOW_CATS['支出'][main]||[]),...(DEMO_FLOW_CATS['收入'][main]||[])];return (cfg[main]||[]).includes(sub)||!all.includes(sub)&&main!=='收入'&&t==='支出';}return !!cfg[main]||!DEMO_FLOW_CATS['支出'][main]&&!DEMO_FLOW_CATS['收入'][main]&&t==='支出';}
function demoFixedCategories(){if(fVal('expenseOperation')!=='add'||!demoQuickMode)return false;const main=demoQuickMode==='checkout'?'結帳':NON_EXPENSE_MAIN,sub=demoQuickMode==='checkout'?'結帳':'繳信用卡';fillFinanceOptions('mainCategory',[[main,main]],main);fillFinanceOptions('subCategory',[[sub,sub]],sub);fEl('expenseForm').querySelector('[name=type]').value='expense';return true;}
window.updateFormSubCategory=function(){if(demoFixedCategories())return;demoOriginalSub();const s=fEl('subCategory'),m=fVal('mainCategory');for(const o of [...s.options])if(o.value&&!demoCategoryAllowed(m,o.value))o.remove();if(!s.value)s.value='';};
window.updateFormDropdowns=function(){demoOriginalDropdown();if(demoFixedCategories())return;const s=fEl('mainCategory');for(const o of [...s.options])if(o.value&&!demoCategoryAllowed(o.value))o.remove();window.updateFormSubCategory();};
function initUnifiedEntry(){
 const ids=['addModal','financeModal','fundModal','demoTransferModal'],panels=ids.map(fEl),shell=fEl('entryShell'),dialog=fEl('entryDialog'),body=fEl('entryBody'),kind=fEl('entryKind'),prev=fEl('entryPrev'),next=fEl('entryNext'),flowBar=fEl('flowStrip'),quick=fEl('quickStrip'),kindRow=fEl('entryKindRow'),footer=fEl('entryFooter');let active=null,flow='',pages=[],page=0,scheduled=false,switched=false,quickDaily='';const dateIds={addModal:'date',fundModal:'fundDate',financeModal:'financeDate',demoTransferModal:'demoTransferDate'};const entryDate=fEl('entryDate');entryDate.onchange=()=>{if(active)fEl(dateIds[active.id]).value=entryDate.value};
 const panel=()=>panels.find(x=>x.style.display==='flex');const form=()=>active?.querySelector('form');
 const action=()=>active?.id==='addModal'?'daily':active?.id==='fundModal'?fVal('fundAction'):active?.id==='demoTransferModal'?'transfer':fVal('financeAction');
 const editing=()=>active?.id==='addModal'?fVal('expenseOperation')==='edit':active?.id==='fundModal'?!!fundEdit:active?.id==='financeModal'?!!financeEdit:false;
 const fromDaily=()=>currentLedgerName()==='日常帳本'&&!editing()&&action()!=='rentRelease';
 const opts=()=>editing()||action()==='rentRelease'?[action()]:fromDaily()?(flow==='income'?['daily','transfer','saveWithdraw','sell']:['daily','checkout','creditPay','transfer','saveDeposit','rentReserve','buy','repay','debtOpen']):isStockLedger()?['buy','sell','stockOpen','saveWithdraw']:['debtOpen','debtAdd','repay'];
 const short={daily:'記帳',checkout:'結帳',creditPay:'繳信用卡',transfer:'轉帳',saveDeposit:'存入存款',saveWithdraw:'取出存款',rentReserve:'留房租',buy:'買股票',sell:'賣股票',repay:'還款',debtOpen:'期初',stockOpen:'期初',debtAdd:'增欠'};
 const labels={daily:'一般記帳',checkout:'結帳',creditPay:'繳信用卡',transfer:'轉帳',...FIN_ACTION_LABEL};
 function viewport(){const v=window.visualViewport;shell.style.setProperty('--entry-vh',`${v?.height||innerHeight}px`);shell.style.setProperty('--entry-top',`${v?.offsetTop||0}px`)}
 function units(f){const a=[];for(const el of f.children){if(el.matches('input[type=hidden],button[type=submit]')||el.contains(fEl('financeAction'))||el.contains(fEl('fundAction'))||el.hidden)continue;if(['financeStockFields','financeDebtFields'].includes(el.id)){for(const x of el.children)if(!x.hidden)a.push(x)}else a.push(el)}return a;}
 function fields(u){return [...u.querySelectorAll('input,select,textarea')].filter(x=>x.willValidate&&!x.closest('[hidden]'));}
 function show(){pages.forEach((a,i)=>a.forEach(x=>x.classList.toggle('entry-off',i!==page)));fEl('entryStep').textContent=pages.length>1?`${page+1}/${pages.length}`:'';prev.hidden=page===0;next.textContent=page===pages.length-1?'儲存':'下一步';}
 function paginate(reset=false){if(!active||shell.hidden||body.hidden)return;const f=form();if(!f)return;const anchor=reset?null:pages[page]?.find(x=>x.contains(document.activeElement))||pages[page]?.[0];f.querySelectorAll('.entry-off').forEach(x=>x.classList.remove('entry-off'));const all=units(f);all.forEach(x=>x.classList.add('entry-unit'));const ds=getComputedStyle(dialog),ss=getComputedStyle(shell),num=x=>parseFloat(x)||0;const visible=[...dialog.children].filter(x=>!x.hidden);const other=visible.filter(x=>x!==body).reduce((s,x)=>s+x.getBoundingClientRect().height,0);const cap=Math.max(45,shell.clientHeight-num(ss.paddingTop)-num(ss.paddingBottom)-num(ds.paddingTop)-num(ds.paddingBottom)-other-num(ds.gap)*(visible.length-1)-3);let result=[],list=[],used=0;const gap=4;for(const el of all){const h=Math.ceil(el.getBoundingClientRect().height)+(list.length?gap:0);if(list.length&&used+h>cap){result.push(list);list=[];used=0;}list.push(el);used+=h;}if(list.length||!result.length)result.push(list);pages=result;const found=anchor?pages.findIndex(a=>a.includes(anchor)):-1;page=reset?0:found>=0?found:Math.min(page,pages.length-1);show();}
 function schedule(reset=false){if(reset){page=0;pages=[]}if(scheduled)return;scheduled=true;requestAnimationFrame(()=>{scheduled=false;paginate(reset)})}
 function refresh(){const p=panel();if(!p){active=null;flow='';quickDaily='';demoQuickMode='';fEl('dailyCategoryRow').hidden=false;shell.hidden=true;document.body.classList.remove('entry-open');return}const changed=p!==active;if(!active&&!switched){flow=p.id==='addModal'?(fVal('expenseOperation')==='edit'?fEl('expenseForm').querySelector('[name=type]').value:''):(['sell','saveWithdraw'].includes(action())?'income':'expense');}active=p;demoQuickMode=p.id==='addModal'&&!editing()?quickDaily:'';fEl('dailyCategoryRow').hidden=!!demoQuickMode||(p.id==='addModal'&&editing()&&[NON_EXPENSE_MAIN,'結帳'].includes(fVal('mainCategory')));if(!flow&&p.id!=='addModal')flow=['sell','saveWithdraw'].includes(action())?'income':'expense';shell.hidden=false;document.body.classList.add('entry-open');viewport();fEl('entryTitle').textContent=editing()?'編輯':'新增資金紀錄';const isDaily=fromDaily(),ready=!isDaily||!!flow;flowBar.hidden=!isDaily;flowBar.querySelectorAll('button').forEach(b=>b.classList.toggle('selected',b.dataset.flow===flow));for(const x of [quick,kindRow,body,footer])x.hidden=!ready;kindRow.hidden=!ready;quick.hidden=!ready||editing()||action()==='rentRelease';if(!ready){fEl('entryStep').textContent='';return}const choices=opts();if(!choices.includes(action()))choices.push(action());fillFinanceOptions('entryKind',choices.map(x=>[x,labels[x]||x]),quickDaily||action());entryDate.value=fVal(dateIds[p.id]);entryDate.max=fEl(dateIds[p.id]).max||'';quick.innerHTML=choices.filter(x=>x!=='debtOpen'||!isDaily).map(x=>`<button type="button" data-mode="${x}" class="quick-btn ${x===(quickDaily||action())?'selected':''}">${short[x]||x}</button>`).join('');kind.disabled=editing()||action()==='rentRelease';if(action()==='daily'&&!editing()&&flow){fEl('expenseForm').querySelector('[name=type]').value=flow;window.updateFormDropdowns();refreshDailyCardSelect(fVal('dailyCardSelect'));}const creditOpt=fEl('payMethod').querySelector('option[value=信用卡]');creditOpt.disabled=demoQuickMode==='creditPay';if(creditOpt.disabled&&fVal('payMethod')==='信用卡')fEl('payMethod').value='';fEl('fundPreview').hidden=true;fEl('financePreview').hidden=true;schedule(changed);}
 function setMode(a){if(!active||editing()||pendingLedgerWrites)return;quickDaily=['checkout','creditPay'].includes(a)?a:'';demoQuickMode=quickDaily;if(quickDaily){flow='expense';a='daily';}const old=active;const date=old.id==='addModal'?fVal('date'):old.id==='fundModal'?fVal('fundDate'):old.id==='demoTransferModal'?fVal('demoTransferDate'):fVal('financeDate');const payer=old.id==='addModal'?fVal('user'):old.id==='fundModal'?fVal('fundPayer'):old.id==='demoTransferModal'?fVal('demoTransferPayer'):fVal('financePayer');const owner=old.id==='addModal'?fVal('targetUser'):old.id==='fundModal'?fVal('fundOwner'):fVal('financeOwner');const method=old.id==='addModal'?fVal('payMethod'):old.id==='fundModal'?fVal('fundMethod'):fVal('financeMethod');const pre={date,payer,owner,method:['銀行','現金'].includes(method)?method:''};switched=true;if(a==='daily'){window.openDailyEntry();if(date)fEl('date').value=date;fEl('expenseForm').querySelector('[name=type]').value=flow||'expense';window.updateFormDropdowns();}else if(a==='transfer'){fEl('demoTransferForm').reset();fEl('demoTransferDate').value=date||formatDate(new Date());for(const id of ['demoTransferPayer','demoTransferReceiver'])fillFinanceOptions(id,[['',''],...registeredMoneyOwners().map(x=>[x,x])],'');fEl('demoTransferModal').style.display='flex';}else openFinanceForm(a,null,pre);const dest=a==='daily'?fEl('addModal'):a==='transfer'?fEl('demoTransferModal'):FUND_ACTIONS.includes(a)?fEl('fundModal'):fEl('financeModal');if(dest.style.display==='flex'){panels.filter(x=>x!==dest).forEach(x=>x.style.display='none');active=dest;refresh();if(quickDaily){demoFixedCategories();refreshDailyCardSelect();}schedule(true);}switched=false;}
 flowBar.onclick=e=>{if(e.target.dataset.flow){if(editing()){if(active?.id!=='addModal'||financeRecordForExpense(fVal('expenseId'))||exceptionExpenseData.some(x=>String(x.id)===fVal('expenseId')&&isCashCorrection(x)))return;flow=e.target.dataset.flow;fEl('expenseForm').querySelector('[name=type]').value=flow;flowBar.querySelectorAll('button').forEach(b=>b.classList.toggle('selected',b.dataset.flow===flow));refreshDailyCardSelect();schedule(true);return;}flow=e.target.dataset.flow;setMode('daily')}};quick.onclick=e=>{if(e.target.dataset.mode&&e.target.dataset.mode!==(quickDaily||action()))setMode(e.target.dataset.mode)};kind.onchange=()=>setMode(kind.value);
 const obs=new MutationObserver(refresh);panels.forEach(p=>obs.observe(p,{attributes:true,attributeFilter:['style']}));fEl('entryBack').onclick=()=>{if(pendingLedgerWrites)return;panels.forEach(x=>x.style.display='none');refresh()};
 function invalid(list){for(const u of list)for(const x of fields(u))if(!x.checkValidity())return x;return null}function showBad(x){const i=pages.findIndex(a=>a.some(u=>u.contains(x)));if(i>=0){page=i;show()}x.reportValidity();}
 function advance(){if(!active||pendingLedgerWrites||isSyncing)return;if(!entryDate.checkValidity()){entryDate.reportValidity();return;}fEl(dateIds[active.id]).value=entryDate.value;const bad=invalid(pages[page]||[]);if(bad){showBad(bad);return}if(page<pages.length-1){page++;show();return}const all=invalid(pages.flat());if(all){showBad(all);return}const f=form();f.noValidate=true;f.requestSubmit();}
 next.onclick=advance;prev.onclick=()=>{if(page>0){page--;show()}};body.addEventListener('change',()=>schedule());body.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.tagName==='INPUT'&&e.target.type!=='checkbox'){e.preventDefault();advance()}});const resize=()=>{viewport();schedule()};window.addEventListener('resize',resize);window.visualViewport?.addEventListener('resize',resize);window.visualViewport?.addEventListener('scroll',resize);
 fEl('demoTransferForm').onsubmit=lockLedgerWrite(async e=>{e.preventDefault();const payer=fVal('demoTransferPayer'),receiver=fVal('demoTransferReceiver'),from=fVal('demoTransferFrom'),to=fVal('demoTransferTo'),amount=fNum('demoTransferAmount'),date=fVal('demoTransferDate');if(!registeredMoneyOwners().includes(payer)||!registeredMoneyOwners().includes(receiver)||!['銀行','現金'].includes(from)||!['銀行','現金'].includes(to)||!Number.isFinite(amount)||amount<=0||!/^\d{4}-\d{2}-\d{2}$/.test(date))return alert('請填妥轉帳資料。');if(payer===receiver&&from===to)return alert('轉出與轉入帳戶不可相同');const sub=from===to?'轉帳':from==='現金'?'現金存入':'現金轉出',id='transfer_'+(globalThis.crypto?.randomUUID?.()||Date.now()+'_'+Math.random().toString(36).slice(2)),ts=getSyncTimestamp(),r={id,date,type:'支出',amount,payMethod:from,user:payer,targetUser:receiver,mainCategory:NON_EXPENSE_MAIN,subCategory:sub,project:'',content:fVal('demoTransferMemo'),ledgerName:'日常帳本',isRepaid:false,updatedAt:ts,isDeleted:false};try{const batch=writeBatch(db);batch.set(doc(db,'expenses',id),r);batch.set(doc(db,'manageData',SYNC_META_DOC_ID),{id:SYNC_META_DOC_ID,type:SYNC_META_TYPE,expenseUpdatedAt:ts},{merge:true});await batch.commit();rawExpensesList.push(r);saveCurrentCache('日常帳本');processAndRenderAll();fEl('demoTransferModal').style.display='none';}catch(err){alert('轉帳失敗：'+err.message);}});refresh();
}

// Limit a sell to the selected owner's holdings at the selected date, including later committed sales.
function sellLimits(){
 const owner=fVal('financeOwner'),date=fVal('financeDate'), cut={date,createdAt:financeEdit?.createdAt??Date.now(),id:financeEdit?.id||'~'};
 const rec=financeRecords().filter(r=>r.id!==financeEdit?.id&&r.owner===owner&&STOCK_ACTIONS.includes(r.action)).sort(financeSort);
 const before=rec.filter(r=>financeSort(r,cut)<=0),after=rec.filter(r=>financeSort(r,cut)>0);
 const result=new Map();for(const x of financeTotals(before).stocks.values()){if(x.quantity>0&&!x.unknownCost)result.set(x.code,{name:x.name,max:x.quantity,running:x.quantity});}
 for(const r of after){const x=result.get(r.stockCode);if(!x)continue;x.running+=r.action==='sell'?-r.quantity:r.quantity;x.max=Math.max(0,Math.min(x.max,x.running));}return result;
}
function refreshSellHoldings(){
 const sell=fVal('financeAction')==='sell',code=fEl('financeCode'),select=fEl('financeSellCode'),qty=fEl('financeQty'),info=fEl('sellAvailable'),name=fEl('financeName');
 code.hidden=sell;code.disabled=sell;select.hidden=!sell;select.disabled=!sell;select.required=sell;name.readOnly=sell;info.hidden=!sell;
 if(!sell){qty.disabled=false;qty.removeAttribute('max');qty.setCustomValidity('');return;}
 const limits=sellLimits(),chosen=code.value.trim().toUpperCase();fillFinanceOptions('financeSellCode',[['',''],...[...limits].filter(([k,v])=>v.max>0).map(([k,v])=>[k,k+' '+(v.name||'')])],chosen);
 code.value=select.value;const x=limits.get(select.value),max=x?.max||0;name.value=x?.name||'';qty.max=String(max);qty.disabled=!max;info.textContent='可賣 '+max.toLocaleString('zh-TW')+' 股';if(Number(qty.value)>max)qty.value=max||'';qty.setCustomValidity('');
}
fEl('financeSellCode').addEventListener('change',()=>{fEl('financeCode').value=fVal('financeSellCode');fEl('financeQty').value='';refreshSellHoldings();});
fEl('financeQty').addEventListener('input',()=>{if(fVal('financeAction')==='sell'){const q=fEl('financeQty'),max=Number(q.max);if(Number(q.value)>max)q.value=max||'';}});
for(const id of ['financeDate','entryDate'])fEl(id).addEventListener('change',()=>{if(id==='entryDate'&&fEl('financeModal').style.display==='flex')fEl('financeDate').value=fVal('entryDate');if(fVal('financeAction')==='sell')refreshSellHoldings();});
function refreshStockCodes(){const list=fEl('stockCodeList');list.replaceChildren();const known=new Map();for(const r of financeRecords())if(r.stockCode&&r.stockName)known.set(r.stockCode,r.stockName);for(const [code,name] of known){const o=document.createElement('option');o.value=code;o.label=name;list.append(o);}}
function updateStockName(){const code=fVal('financeCode').trim().toUpperCase();const found=financeRecords().find(r=>r.stockCode===code&&r.stockName);if(found)fEl('financeName').value=found.stockName;}
fEl('financeCode').addEventListener('input',updateStockName);fEl('financeCode').addEventListener('change',updateStockName);
for(const id of ['financeQty','financePrice','financeFee'])fEl(id).addEventListener('input',()=>{const q=fNum('financeQty'),p=fNum('financePrice');fEl('financeTotalCost').required=fVal('financeAction')==='buy'&&!q&&!p;if(q>0&&p>0)fEl('financeTotalCost').value=fRound(q*p+fNum('financeFee'));});
fEl('subCategory').addEventListener('change',()=>{if(fVal('expenseOperation')==='add'&&fVal('mainCategory')==='固定支出'&&fVal('subCategory')==='房租'){fEl('user').value='老婆';fEl('targetUser').value='老婆';fEl('payMethod').value='現金';refreshDailyCardSelect();}});

let correctingDebt=null, reviewingCorrection=null;
function openDebtCorrection(x,review=null){
 if(!review&&financeRecords().some(r=>r.action==='debtAdjust'&&r.reviewPending===true&&debtKey(r)===JSON.stringify([x.owner,x.kind,x.name])))return alert('此欠款已有待校正差額，請到日常帳本 → 異常處理。');
 correctingDebt=x;reviewingCorrection=review;const card=x.kind==='信用卡',unknown=card&&x.limit==null;
 fEl('debtCorrectionSave').textContent='儲存';fEl('debtCorrectionTitle').textContent=review?'編輯':'校正';
 fEl('debtCorrectionOwner').textContent=x.owner;
 fEl('debtCorrectionName').textContent=x.name;
 fEl('debtCorrectionCurrentLabel').textContent=card?'目前可用':'目前未還';
 fEl('debtCorrectionCurrentWrap').hidden=unknown;
 fEl('debtCorrectionCurrent').textContent=unknown?'':fMoney(card?fRound(x.limit-x.balance):x.balance);
 fEl('debtCorrectionLabel').textContent=card?'可用餘額':'未還款';
 fEl('debtCorrectionLimitWrap').hidden=!unknown;fEl('debtCorrectionLimit').required=unknown;fEl('debtCorrectionLimit').value=unknown?(review?.creditLimit??''):x.limit??'';
 const v=fEl('debtCorrectionValue');v.value=review?(card?fRound((x.limit??review.creditLimit)-review.correctionTarget):review.correctionTarget):unknown?'':card?fRound(x.limit-x.balance):x.balance;
 if(card){v.removeAttribute('min');if(unknown)v.removeAttribute('max');else v.max=x.limit;}else{v.min='0';v.removeAttribute('max');}
 fEl('debtCorrectionDialog').showModal();
}
fEl('debtCorrectionBack').onclick=()=>fEl('debtCorrectionDialog').close();
fEl('debtCorrectionForm').onsubmit=lockLedgerWrite(async function(e){
 e.preventDefault();const btn=fEl('debtCorrectionSave');if(btn.disabled||!correctingDebt)return;btn.disabled=true;
 try{const x=correctingDebt,review=reviewingCorrection,records=await latestFinanceRecords(),key=JSON.stringify([x.owner,x.kind,x.name]),fresh=financeTotals(records).debts.get(key);
 if(!fresh||fresh.balance!==x.balance||fresh.limit!==x.limit)throw Error('欠款已更新，請返回後重新校正。');
 const pending=records.find(r=>r.action==='debtAdjust'&&r.reviewPending===true&&debtKey(r)===key);
 if(review?(!pending||pending.id!==review.id||pending.updatedAt!==review.updatedAt):!!pending)throw Error('已有其他待校正紀錄或紀錄已更新，請重新同步。');
 const card=x.kind==='信用卡',limit=card?(x.limit??fNum('debtCorrectionLimit')):null,value=fNum('debtCorrectionValue'),target=card?fRound(limit-value):value;
 if(fVal('debtCorrectionValue').trim()===''||!Number.isFinite(target)||target<0||card&&(!Number.isSafeInteger(limit)||limit<0||(x.limit==null&&fVal('debtCorrectionLimit').trim()==='')))throw Error('請輸入正確金額。');
 const delta=fRound(target-fresh.balance);
 if(delta!==0||card&&x.limit==null||review){
 const r={id:review?.id||'fin_'+(globalThis.crypto?.randomUUID?.()||Date.now()+'_'+Math.random().toString(36).slice(2)),type:FINANCE_TYPE,ledgerName:LOAN_LEDGER,action:'debtAdjust',owner:x.owner,payer:x.owner,method:'銀行',debtKind:x.kind,debtName:x.name,amount:delta,date:formatDate(new Date()),memo:'餘額校正',createdAt:review?.createdAt??Date.now(),isDeleted:false,reviewPending:!review,correctionTarget:target};
 if(review)r.updatedAt=review.updatedAt;
 if(card&&x.limit==null)r.creditLimit=limit;if(!card)r.loanCategory=x.loanCategory||inferLoanCategory(x.name);
 financeEdit=review||null;try{if(await commitFinanceRecord(r)===false)return;}finally{financeEdit=null;}
 alert(review?'校正完成。':'差額已移至日常帳本 → 異常，確認前不會改變餘額。');
 }
 fEl('debtCorrectionDialog').close();correctingDebt=null;reviewingCorrection=null;
 }catch(err){alert('無法校正：'+err.message);}finally{btn.disabled=false;}
});


// ===== 校正差額集中核對；保留原始連動主檔 =====
function isCashCorrection(e){return !e.financeId&&String(e.mainCategory||'').includes('校正')&&e.subCategory==='未選擇小項目';}
function refreshCashCorrectionAmounts(){
 if(currentLedgerName()!=='日常帳本')return;
 for(const e of exceptionExpenseData){
  if(!isCashCorrection(e)||e.correctionTarget==null||e.correctionTarget==='')continue;
  const b=getUnallocatedBalance(e.user),actual=Number(e.correctionTarget),current=b[e.payMethod==='銀行'?'bank':'cash'];
  if(!Number.isFinite(actual))continue;
  const delta=fRound(actual-current);e.type=delta<0?'支出':'收入';e.amount=Math.abs(delta);
 }
}
// Native dialogs are also kept open on Escape / platform close requests.
document.querySelectorAll('dialog').forEach(d=>d.addEventListener('cancel',e=>e.preventDefault()));
const originalExceptionRenderer=window.renderExceptionList;
window.renderExceptionList=function(){
 originalExceptionRenderer();
 if(currentLedgerName()!=='日常帳本')return;
 const list=fEl('exceptionList');if(!list)return;
 const records=financeRecords(),debts=financeTotals(records).debts;
 const pending=records.filter(r=>['debtAdjust','saveAdjust'].includes(r.action)&&r.reviewPending===true).sort((a,b)=>financeSort(b,a));
 const cashPending=exceptionExpenseData.filter(isCashCorrection);
 if(!pending.length&&!cashPending.length)return;
 if(!exceptionExpenseData.length)list.replaceChildren();
 const panel=document.createElement('section');panel.className='correction-review-panel';
 const title=document.createElement('h3');title.textContent='待校正';panel.append(title);
 const button=(label,handler)=>{const b=document.createElement('button');b.type='button';b.className='finance-small-btn';b.textContent=label;b.onclick=handler;return b;};
 const addRelated=(box,related)=>{
  const d=document.createElement('details');const summary=document.createElement('summary');summary.textContent='相關連動';d.append(summary);
  if(!related.length){const empty=document.createElement('div');empty.textContent='無相關連動';d.append(empty);}
  for(const r of related.sort((a,b)=>financeSort(b,a))){
   const row=document.createElement('div');row.className='correction-related-row';const label=document.createElement('span');label.textContent=`${r.date} ${FIN_ACTION_LABEL[r.action]||r.action} ${r.stockCode||r.debtName||''} ${fMoney(r.amount)}`;row.append(label);
   if(!LEGACY_FIN_ACTIONS.includes(r.action))row.append(button('編輯',()=>{if(r.action==='cardSpend'){window.editExpense(r.id);}else openFinanceForm(r.action,r);}));d.append(row);
  }box.append(d);
 };
 const make=(name,sub)=>{const box=document.createElement('article');box.className='correction-review-card';const head=document.createElement('strong');head.textContent=name;const info=document.createElement('div');info.textContent=sub;box.append(head,info);panel.append(box);return box;};
 for(const r of pending){
  if(r.action==='saveAdjust'){
   const x=fundTotals(records).get(fundKey(r.owner,r.method))?.savings||0,delta=fRound(r.correctionTarget-x);
   const box=make(`${r.owner}・${r.method}存款`,`存款差額 ${delta>0?'+':''}${fMoney(delta)}｜目標 ${fMoney(r.correctionTarget)}`);
   const actions=document.createElement('div');actions.className='correction-review-actions';actions.append(button('編輯',()=>openSavingsCorrection(r.owner,r.method,r)),button('刪除',lockLedgerWrite(async()=>{if(!confirm('取消此筆待校正差額？'))return;try{financeEdit=null;await commitFinanceRecord(r,true);}catch(err){alert('刪除失敗：'+err.message);}})));box.append(actions);
   addRelated(box,records.filter(t=>['saveDeposit','saveWithdraw'].includes(t.action)&&t.owner===r.owner&&t.method===r.method));continue;
  }
  const x=debts.get(debtKey(r));const delta=x?fRound(r.correctionTarget-x.balance):r.amount;
  const box=make(`${r.owner}・${r.debtName}`,`欠款差額 ${delta>0?'+':''}${fMoney(delta)}｜目標 ${fMoney(r.correctionTarget)}`);box.classList.add('v23-pending-debt');
  const actions=document.createElement('div');actions.className='correction-review-actions';
  if(x)actions.append(button('編輯',()=>openDebtCorrection(x,r)));
  actions.append(button('刪除',lockLedgerWrite(async()=>{if(!confirm('取消此筆待校正差額？'))return;try{financeEdit=null;await commitFinanceRecord(r,true);}catch(err){alert('刪除失敗：'+err.message);}})));box.append(actions);
  addRelated(box,records.filter(t=>t.action!=='debtAdjust'&&!FUND_ACTIONS.includes(t.action)&&!STOCK_ACTIONS.includes(t.action)&&!LEGACY_FIN_ACTIONS.includes(t.action)&&debtKey(t)===debtKey(r)));
 }
 for(const e of cashPending){
  const box=make(`${e.user}・${e.payMethod}`,`${e.date}｜${e.type}差額 ${fMoney(e.amount)}`);
  const actions=document.createElement('div');actions.className='correction-review-actions';
  if(e.amount!==0)actions.append(button('編輯',()=>window.editExpense(e.id)));
  actions.append(button(e.amount===0?'完成':'刪除',()=>window.deleteExpense(e.id)));box.append(actions);
  addRelated(box,records.filter(r=>CASH_ACTIONS.includes(r.action)&&r.method===e.payMethod&&(r.payer===e.user||r.owner===e.user)));
  const related=box.querySelector('details');for(const t of validExpenseData.filter(t=>!t.financeId&&(isTransferRecord(t)||isCashDepositRecord(t)||isCashWithdrawRecord(t))&&(t.user===e.user||t.parsedTargets?.includes(e.user)))){const row=document.createElement('div');row.className='correction-related-row';const label=document.createElement('span');label.textContent=`${t.date} ${t.subCategory} ${fMoney(t.amount)}`;row.append(label,button('編輯',()=>window.editExpense(t.id)));related.append(row);}
 }
 // The original list continues to show unrelated exceptions only; correction cards replace duplicates.
 if(cashPending.length){const saved=exceptionExpenseData;try{exceptionExpenseData=saved.filter(e=>!isCashCorrection(e));originalExceptionRenderer();if(!exceptionExpenseData.length)list.replaceChildren();}finally{exceptionExpenseData=saved;}}
 list.prepend(panel);
};

// V15：校正視窗與新增記帳使用相同版型；只調整顯示及表單提交入口。
fEl('cashCorrectionForm').addEventListener('submit',e=>{e.preventDefault();if(!fEl('adjSubmitBtn').disabled)window.submitBalanceAdjustment();});
function updateCorrectionViewport(){const v=window.visualViewport;document.documentElement.style.setProperty('--correction-vh',`${v?.height||innerHeight}px`);document.documentElement.style.setProperty('--correction-top',`${v?.offsetTop||0}px`);}
window.addEventListener('resize',updateCorrectionViewport);window.visualViewport?.addEventListener('resize',updateCorrectionViewport);window.visualViewport?.addEventListener('scroll',updateCorrectionViewport);updateCorrectionViewport();

// V15: preview actual ledger effects before committing any edit.
function previewDailyBalances(rows,records,owners){
 const saved=validExpenseData;
 try{
  validExpenseData=rows.filter(x=>x&&!x.isDeleted).map(x=>({...x,parsedTargets:String(x.targetUser||x.user||'').split(',').map(y=>y.trim()).filter(Boolean)}));
  // Unclassified correction entries do not participate in actual balances.
  validExpenseData=validExpenseData.filter(x=>!isCashCorrection(x)&&(currentLedgerName()==='日常帳本'?!getExceptionReason(x):financeOwners().includes(x.user)&&x.parsedTargets.every(t=>financeOwners().includes(t))));
  const m=new Map(),funds=fundTotals(records);
  for(const owner of owners){const b=getUnallocatedBalance(owner);for(const [method,field] of [['現金','cash'],['銀行','bank']]){const f=funds.get(fundKey(owner,method));m.set(owner+'・'+method,fRound(b[field]-(f?.savings||0)-(f?.rent||0)));}}
  return m;
 }finally{validExpenseData=saved;}
}
function buildReviewRows(old,newRecord,before,after,oldDaily,newDaily){
 const rows=[],text=x=>x==null||x===''?'—':String(x),add=(label,a,b)=>{if(text(a)!==text(b))rows.push([label,text(a),text(b)]);};
 const names={date:'日期',type:'收支',action:'交易類型',amount:'金額',user:'付款人',targetUser:'被使用者',payMethod:'付款方式',mainCategory:'大項目',subCategory:'小項目',project:'專案',content:'備註',isRepaid:'已還款',owner:'所有人／還款人',payer:'付款人／收款人',method:'帳戶',stockCode:'股票代號',stockName:'股票名稱',quantity:'股數',unitPrice:'每股價格',fee:'手續費',tax:'交易稅',debtKind:'欠款類型',debtName:'欠款名稱',loanCategory:'貸款分類',creditLimit:'信用卡額度',dailyMain:'大項目',dailySub:'小項目',dailyTarget:'被使用者',dailyProject:'專案',dailyRepaid:'已還款',memo:'備註',correctionTarget:'校正目標',reviewPending:'待校正'};
 const currency=new Set(['amount','unitPrice','fee','tax','creditLimit','correctionTarget']);
 const value=(k,v)=>v==null||v===''?'—':currency.has(k)?fMoney(Number(v)):typeof v==='boolean'?(v?'是':'否'):k==='action'?(FIN_ACTION_LABEL[v]||v):v;
 for(const [key,label] of Object.entries(names))add(label,value(key,old?.[key]),value(key,newRecord?.[key]));
 const impacts=[];function metric(label,a,b,fmt=fMoney){if(fRound(a)!==fRound(b))impacts.push([label,fmt(a),fmt(b)]);}
 const bt=financeTotals(before),at=financeTotals(after);
 for(const k of new Set([...bt.stocks.keys(),...at.stocks.keys()])){const a=bt.stocks.get(k),b=at.stocks.get(k),n=(b||a).owner+'・'+(b||a).code;metric('存款帳本｜'+n+' 股數',a?.quantity||0,b?.quantity||0,x=>String(fRound(x))+' 股');metric('存款帳本｜'+n+' 成本',a?.cost||0,b?.cost||0);metric('存款帳本｜'+n+' 賣出損益',a?.realized||0,b?.realized||0);metric('存款帳本｜'+n+' 賣出金額',a?.sold||0,b?.sold||0);}
 for(const k of new Set([...bt.debts.keys(),...at.debts.keys()])){const a=bt.debts.get(k),b=at.debts.get(k),n=(b||a).owner+'・'+(b||a).name;metric('貸款帳本｜'+n+' 欠款',a?.balance||0,b?.balance||0);if((b||a).kind==='信用卡'){metric('信用卡｜'+n+' 額度',a?.limit||0,b?.limit||0);metric('日常帳本｜'+n+' 可用',cardDailyAvailable(a),cardDailyAvailable(b));}}
 const bf=fundTotals(before),af=fundTotals(after);
 for(const k of new Set([...bf.keys(),...af.keys()])){const a=bf.get(k),b=af.get(k),n=(b||a).owner+'・'+(b||a).method;metric('存款帳本｜'+n+' 存款',a?.savings||0,b?.savings||0);metric('日常帳本｜'+n+' 房租預留',a?.rent||0,b?.rent||0);}
 const owners=new Set([...financeOwners(),oldDaily?.user,newDaily?.user,...String(oldDaily?.targetUser||'').split(','),...String(newDaily?.targetUser||'').split(',')].filter(Boolean));
 // Use only the two changed daily entries plus total allocation differences; this is a delta, not an invented absolute balance.
 const a=previewDailyBalances([oldDaily],before,owners),b=previewDailyBalances([newDaily],after,owners);
 for(const k of new Set([...a.keys(),...b.keys()])){const delta=fRound((b.get(k)||0)-(a.get(k)||0));if(delta){if(currentLedgerName()==='日常帳本'){const [owner,method]=k.split('・'),balance=window.getUserBalance(owner)[method==='現金'?'cash':'bank'];impacts.push(['日常帳本｜'+k+' 可用（試算）',fMoney(balance),fMoney(balance+delta)]);}else impacts.push(['日常帳本｜'+k+' 可用差額','—',(delta>0?'+':'')+fMoney(delta)]);}}
 // Show changes in categorized spending, rather than pretending that a pending anomaly already consumed budget.
 const budgetMap=e=>{const m=new Map();if(e&&!isCashCorrection(e)&&e.type==='支出'&&(e.mainCategory==='結帳'||isBudgetExpense(e))&&(currentLedgerName()!=='日常帳本'||!getExceptionReason({...e,parsedTargets:String(e.targetUser||e.user||'').split(',').map(x=>x.trim()).filter(Boolean)}))){const targets=[...new Set(String(e.targetUser||e.user||'').split(',').map(x=>x.trim()).filter(Boolean))];for(const t of targets)m.set(t+'・'+mappedCategory(e),Number(e.amount||0)/Math.max(1,targets.length));}return m;};
 const am=budgetMap(oldDaily),bm=budgetMap(newDaily);for(const k of new Set([...am.keys(),...bm.keys()]))metric('支出統計｜'+k+'（本筆）',am.get(k)||0,bm.get(k)||0);
 return {rows,impacts};
}
function makeOptionalLink(prior,r,before,after){
 let key,label;
 if(prior.action!==r.action)return null;
 if(['buy','sell','repay'].includes(r.action)){key='dailyLinkSnapshot';label='日常帳本對應明細、資金及支出';}
 else if(r.action==='cardSpend'){key='debtLinkSnapshot';label='貸款帳本信用卡欠款及可用額度';}
 else return null;
 const record={...r,[key]:linkSnapshot(prior[key]||prior)};
 const alternative=after.map(x=>x.id===r.id?record:x);
 const full=buildReviewRows(prior,r,before,after,financeDailyExpense(prior),financeDailyExpense(r));
 const skip=buildReviewRows(prior,r,before,alternative,financeDailyExpense(prior),financeDailyExpense(record));
 if(JSON.stringify(full.impacts)===JSON.stringify(skip.impacts)&&!prior[key]&&JSON.stringify(financeDailyExpense(r))===JSON.stringify(financeDailyExpense(record)))return null;
 return {record,after:alternative,label,defaultLink:!prior[key],skip};
}
function reviewChanges(old,newRecord,before,after,oldDaily,newDaily,optional=null){
 const {rows,impacts}=buildReviewRows(old,newRecord,before,after,oldDaily,newDaily);
 const dialog=fEl('editReviewDialog'),body=fEl('editReviewBody'),prev=fEl('editReviewPrev'),next=fEl('editReviewNext'),back=fEl('editReviewBack'),step=fEl('editReviewStep');
 const fullMap=new Map(impacts.map(x=>[x[0],x])),skipMap=new Map((optional?.skip.impacts||[]).map(x=>[x[0],x]));
 const allLabels=[...new Set([...fullMap.keys(),...skipMap.keys()])];
 const items=rows.map(x=>({group:'修正內容',row:x}));if(!rows.length)items.push({group:'修正內容',row:['欄位','無變動','無變動']});
 if(optional)items.push({group:'連動選擇',option:true});
 for(const label of allLabels){const full=fullMap.get(label),skip=skipMap.get(label),base=full||skip;items.push({group:'連動變動',row:full||[label,base[1],base[1]],skip:skip||[label,base[1],base[1]],optional:!!optional&&JSON.stringify(full||null)!==JSON.stringify(skip||null)});}
 if(!allLabels.length)items.push({group:'連動變動',row:['金額','無變動','無變動']});
 return new Promise(resolve=>{let index=0,link=optional?.defaultLink??true;const pages=[];for(let i=0;i<items.length;i+=3)pages.push(items.slice(i,i+3));
 const finish=ok=>{dialog.close();resolve(ok?{link}:false);};
 const toggle=()=>{link=!link;render();};
 const button=()=>{const b=document.createElement('button');b.type='button';b.className='review-link-toggle'+(!link?' is-off':'');b.textContent=link?'✓':'×';b.setAttribute('aria-label',link?'取消此組連動':'恢復此組連動');b.setAttribute('aria-pressed',String(link));b.onclick=toggle;return b;};
 const render=()=>{body.replaceChildren();let last='';for(const x of pages[index]){if(x.group!==last){const h=document.createElement('strong');h.className='review-section';h.textContent=x.group;body.append(h);last=x.group;}
  const card=document.createElement('div');card.className='review-change';
  if(x.option){const top=document.createElement('header');const label=document.createElement('span');label.textContent=optional.label;top.append(label,button());const note=document.createElement('small');note.textContent=link?'已選擇同步修改；點 ✓ 取消。':'不連動：對應紀錄保留原金額；點 × 恢復。';card.append(top,note);body.append(card);continue;}
  const row=optional&&!link&&x.optional?x.skip:x.row,top=document.createElement('header'),label=document.createElement('span');label.textContent=row[0];top.append(label);if(x.optional)top.append(button());else if(x.group==='連動變動'&&row[0]!=='金額'){const lock=document.createElement('small');lock.className='review-required';lock.textContent='同筆';lock.title='與原交易或同一帳戶金額共同計算，不可獨立取消';top.append(lock);}
  const vals=document.createElement('div');for(const [i,t] of row.slice(1).entries()){const v=document.createElement('span');v.textContent=t;v.className=i?'review-after':'review-before';vals.append(v);if(!i){const arrow=document.createElement('span');arrow.textContent='→';vals.append(arrow);}}card.append(top,vals);if(x.optional&&!link)card.classList.add('review-link-off');body.append(card);
 }step.textContent=(index+1)+'/'+pages.length;prev.hidden=index===0;next.textContent=index===pages.length-1?'確認修正':'下一步';};
 back.onclick=()=>finish(false);prev.onclick=()=>{if(index>0){index--;render();}};next.onclick=()=>{if(index<pages.length-1){index++;render();}else finish(true);};render();dialog.showModal();});
}


// V17: 存款餘額校正，待確認時不影響任何金額；確認後只調整專款配置。
function validateSavingsCorrection(r){
 if(r.action!=='saveAdjust'||!['老婆','老公'].includes(r.owner)||!financeOwners().includes(r.owner)||r.payer!==r.owner||!['銀行','現金'].includes(r.method)||!/^\d{4}-\d{2}-\d{2}$/.test(r.date)||r.date>formatDate(new Date())||!Number.isFinite(r.amount)||r.correctionTarget==null||!Number.isFinite(r.correctionTarget)||r.correctionTarget<0)throw Error('存款校正資料不完整。');
}
let savingsCorrection=null;
function openSavingsCorrection(owner,method='銀行',review=null){
 if(isSyncing||pendingLedgerWrites)return alert('資料同步中，請稍後操作。');
 if(!['老婆','老公'].includes(owner)||!financeOwners().includes(owner))return alert('請先確認使用者。');
 savingsCorrection={owner,review};fEl('savingCorrectionOwner').textContent=owner;fEl('savingCorrectionTitle').textContent=review?'編輯':'校正';
 fEl('savingCorrectionMethod').value=method;fEl('savingCorrectionMethod').disabled=!!review;
 refreshSavingsCorrection();fEl('savingCorrectionValue').value=review?review.correctionTarget:savingsCorrection.current;
 fEl('savingCorrectionDialog').showModal();
}
function refreshSavingsCorrection(){if(!savingsCorrection)return;const method=fVal('savingCorrectionMethod');const current=fundTotals(financeRecords()).get(fundKey(savingsCorrection.owner,method))?.savings||0;savingsCorrection.current=current;fEl('savingCorrectionCurrent').textContent=fMoney(current);fEl('savingCorrectionValue').value=current;}
fEl('savingCorrectionMethod').onchange=refreshSavingsCorrection;
fEl('savingCorrectionBack').onclick=()=>{if(!pendingLedgerWrites){fEl('savingCorrectionDialog').close();savingsCorrection=null;}};
fEl('savingCorrectionForm').onsubmit=lockLedgerWrite(async e=>{
 e.preventDefault();const btn=fEl('savingCorrectionSave');if(btn.disabled||!savingsCorrection)return;btn.disabled=true;
 try{const {owner,review,current}=savingsCorrection,method=fVal('savingCorrectionMethod'),target=fRound(fNum('savingCorrectionValue'));
  if(fVal('savingCorrectionValue').trim()===''||!Number.isFinite(target)||target<0)throw Error('請輸入實際不可動用存款餘額。');
  const records=await latestFinanceRecords(),key=fundKey(owner,method),fresh=fundTotals(records).get(key)?.savings||0;
  if(fresh!==current)throw Error('存款已更新，請返回重新校正。');
  const pending=records.find(r=>r.action==='saveAdjust'&&r.reviewPending===true&&fundKey(r.owner,r.method)===key);
  if(review?(!pending||pending.id!==review.id||pending.updatedAt!==review.updatedAt):!!pending)throw Error('此帳戶已有待校正或紀錄已更新，請到日常帳本 → 異常處理。');
  const delta=fRound(target-fresh);
  if(delta!==0||review){
   const r={id:review?.id||'fin_'+(globalThis.crypto?.randomUUID?.()||Date.now()+'_'+Math.random().toString(36).slice(2)),type:FINANCE_TYPE,ledgerName:STOCK_LEDGER,action:'saveAdjust',owner,payer:owner,method,date:formatDate(new Date()),amount:delta,memo:'存款校正',createdAt:Date.now(),isDeleted:false,reviewPending:!review,correctionTarget:target};
   if(review)r.updatedAt=review.updatedAt;
   financeEdit=review||null;try{if(await commitFinanceRecord(r)===false)return;}finally{financeEdit=null;}
   alert(review?'校正完成，日常可用資金已連動。':'差額已移至日常帳本 → 異常，確認前不會改變餘額。');
  }
  fEl('savingCorrectionDialog').close();savingsCorrection=null;
 }catch(err){alert('無法校正：'+err.message);}finally{btn.disabled=false;}
});

// V23: direct correction from the debt overview; existing correction workflow is unchanged.
function openOverviewDebtChoice(owner){
 if(isSyncing||pendingLedgerWrites)return alert('資料同步中，請稍後操作。');
 const rows=[...financeTotals(financeRecords()).debts.values()].filter(x=>x.owner===owner&&isMoneyOwner(x.owner)).sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name));
 if(!rows.length)return alert('尚未登記欠款，請先在貸款或信用卡頁新增。');
 if(rows.length===1)return openDebtCorrection(rows[0]);
 const d=document.createElement('dialog');d.className='v23-debt-choice';const head=document.createElement('div');head.className='correction-head';const back=document.createElement('button');back.type='button';back.textContent='返回';back.className='correction-back';const title=document.createElement('strong');title.textContent=owner+'・校正';head.append(back,title,document.createElement('span'));d.append(head);
 const label=document.createElement('label');label.textContent='校正項目';const select=document.createElement('select');rows.forEach((x,i)=>select.add(new Option(`${x.kind}・${x.name}`,String(i))));label.append(select);d.append(label);
 const next=document.createElement('button');next.type='button';next.className='correction-save';next.textContent='下一步';d.append(next);back.onclick=()=>d.close();next.onclick=()=>{const x=rows[Number(select.value)];if(x){d.close();openDebtCorrection(x);}};d.addEventListener('cancel',e=>e.preventDefault());d.addEventListener('close',()=>d.remove(),{once:true});document.body.append(d);d.showModal();
}

// Classification deletion: verify references across ALL ledgers, not only the current cache.
// Only delete category documents; never edit an expense or a finance master during deletion.
const v23OriginalDelete=window.deleteItem;
function v23ProtectedCategory(main,sub){
 return [NON_EXPENSE_MAIN,'結帳','股票交易','股票收益','交易費用','存款','貸款債務','信用卡債務'].includes(main)||main==='固定支出'&&(sub==null||['貸款','房租'].includes(sub));
}
window.deleteItem=async function(type,id){
 if(!['大分類','小分類'].includes(type))return v23OriginalDelete(type,id);
 if(isSyncing||pendingLedgerWrites)return alert('資料同步中，請稍後操作。');
 const local=appData[type].find(x=>String(x.id)===String(id));if(!local)return alert('找不到分類。');
 const isMain=type==='大分類',main=isMain?local.name:local.parentName,sub=isMain?null:local.name;
 if(local.builtin||isBuiltinStockCategory(id)||v23ProtectedCategory(main,sub))return alert('此為帳本必要分類，不能刪除，以免破壞連動。');
 if(!confirm(`檢查並刪除未使用的${isMain?'大項目（含其小項目）':'小項目'}「${isMain?main:main+'／'+sub}」？\n仍有歷史明細或連動引用時將停止，不修改任何交易。`))return;
 return lockLedgerWrite(async()=>{try{
  const start=await readSyncMeta();const ref=doc(db,'manageData',String(id)),snap=await getDoc(ref);if(!snap.exists())throw Error('分類已被其他裝置刪除，請同步後再試。');const live=snap.data();if(live.type!==type||live.name!==local.name||(!isMain&&live.parentName!==main))throw Error('分類已變更，請同步後再試。');
  const scope=e=>!live.ledgerName||e.ledgerName===live.ledgerName;
  const matches=e=>!!e&&e.isDeleted!==true&&scope(e)&&e.mainCategory===main&&(isMain||e.subCategory===sub);
  const check=query(collection(db,'expenses'),where('mainCategory','==',main),...(isMain?[]:[where('subCategory','==',sub)]));
  const found=await getDocs(check);if(found.docs.some(d=>matches(d.data())))return alert('此分類仍有歷史明細使用，未刪除。請先整理或轉移明細。');
  const fin=await latestFinanceRecords();if(fin.some(r=>matches(financeViewExpense(r))||matches(financeDailyExpense(r))||matches(financeViewExpense(r,true))||r.dailyLinkSnapshot&&matches(financeDailyExpense({...r.dailyLinkSnapshot,id:r.id}))))return alert('此分類仍有金融連動紀錄，未刪除。');
  const refs=[ref],ids=new Set([String(id)]);
  if(isMain){const children=await getDocs(query(collection(db,'manageData'),where('parentName','==',main)));for(const d of children.docs){const x=d.data();if(x.type!=='小分類')continue;if((x.ledgerName||'')!==(live.ledgerName||''))throw Error('有不同帳本範圍的小項目，請先逐一整理。');if(v23ProtectedCategory(main,x.name))throw Error('包含必要連動分類，無法刪除。');refs.push(d.ref);ids.add(String(x.id||d.id));}}
  const end=await readSyncMeta();if(Number(start.manageUpdatedAt||0)!==Number(end.manageUpdatedAt||0)||Number(start.expenseUpdatedAt||0)!==Number(end.expenseUpdatedAt||0))throw Error('檢查期間資料已更新，請再試一次。');
  if(refs.length>450)throw Error('小項目過多，請分批刪除。');
  const batch=writeBatch(db),ts=getSyncTimestamp();for(const r of refs)batch.delete(r);batch.set(doc(db,'manageData',SYNC_META_DOC_ID),{id:SYNC_META_DOC_ID,type:SYNC_META_TYPE,manageUpdatedAt:ts},{merge:true});await batch.commit();
  rawManageList=rawManageList.filter(x=>!ids.has(String(x.id)));saveCurrentCache(currentLedgerName());processAndRenderAll();refreshBudgetEditor(true);alert('已刪除未使用分類；歷史明細未變更。');
 }catch(err){alert('未刪除分類：'+err.message);}})();
};

// Money color convention: signed amounts green/red; debt balances always red (including zero).
function v23MoneyStyle(root){
 if(!root)return;
 const parse=t=>{const m=String(t).trim().match(/^([+−-]?)\s*\$?\s*([+−-]?)\s*(\d[\d,]*(?:\.\d+)?)\s*(%)?$/);return m?Number(m[3].replaceAll(',',''))*((m[1]==='-'||m[1]==='−'||m[2]==='-'||m[2]==='−')?-1:1):null;};
 const nodes=root.querySelectorAll('strong,b,output,.review-before,.review-after,.compare-val-main,.compare-diff,.budget-rem-label + strong,#adjSysBalance,.daily-card-setting small');
 for(const el of nodes){if(el.children.length)continue;const t=el.textContent.trim(),context=el.closest('.review-change'),heading=context?.querySelector('header span')?.textContent||'';const metric=el.parentElement?.querySelector(':scope > span:first-child')?.textContent||'';const debt=el.classList.contains('v23-debt-money')||!!el.closest('#fundsOverview.v23-loan')||/欠款|未還款/.test(metric)||/欠款|未還款/.test(heading)||el.id==='debtCorrectionCurrent'&&fEl('debtCorrectionCurrentLabel').textContent==='目前未還';
  if(!debt&&!/[\$%]/.test(t)&&el.id!=='adjSysBalance')continue;
  const n=parse(t.replace(/^可用\s*/,''));if(n==null)continue;el.style.setProperty('color',debt||n<0?'#c62828':n>0?'#16803c':'#555','important');
 }
}

// Fit requested pages into the actual visible viewport. Overflow is paged, not clipped.
let v23FitFrame=0,v23FitKey='',v23FitIndex=0;
function v23Schedule(){if(v23FitFrame)return;v23FitFrame=requestAnimationFrame(()=>{v23FitFrame=0;v23Layout();});}
function v23Layout(){
 const page=document.querySelector('.page.active'),mode=currentLedgerName();if(!page)return;
 const wanted=page.id==='page-funds'||page.id==='page-finance-extra'&&isFinanceLedger()||page.id==='page-finance-overview'&&mode===LOAN_LEDGER||page.id==='page-compare'&&mode==='日常帳本';
 document.body.classList.toggle('v23-compact',wanted);document.querySelectorAll('.page.v23-fit').forEach(x=>x.classList.toggle('v23-fit',wanted&&x===page));
 if(!wanted){v23FitKey='';document.documentElement.style.removeProperty('--v25-nav-inset');return;}page.classList.add('v23-fit');
 const root=page.id==='page-funds'?fEl('fundsOverview'):page.id==='page-compare'?page:isStockLedger()?fEl('fundPanel'):fEl('financePanel');if(!root||root.hidden)return;
 root.classList.add('v23-fit-root');root.classList.toggle('v28-money',page.id!=='page-compare');root.classList.toggle('v24-daily-funds',page.id==='page-funds'&&mode==='日常帳本');root.classList.toggle('v23-loan',page.id==='page-funds'&&mode===LOAN_LEDGER);
 const key=mode+'|'+page.id;if(key!==v23FitKey){v23FitKey=key;v23FitIndex=0;window.scrollTo(0,0);}
 root.querySelectorAll(':scope > .v23-pager').forEach(x=>x.remove());
 const restore=()=>{for(const x of root.querySelectorAll('[data-v25-split]')){const entry=x._v25Original;if(entry?.marker?.isConnected){entry.marker.replaceWith(entry.item);x.remove();}}for(const x of root.children){x.classList.remove('v23-page-hidden');if(x.dataset.v23Zoom){x.style.removeProperty('zoom');delete x.dataset.v23Zoom;}}};restore();
 const title=[...root.children].find(x=>x.classList.contains('section-title'));
 const vv=window.visualViewport,viewport=Math.min(window.innerHeight,(vv?.height||window.innerHeight)+(vv?.offsetTop||0)),nav=document.querySelector('.bottom-nav');
 document.documentElement.style.setProperty('--v25-nav-inset',Math.max(0,window.innerHeight-viewport)+'px');
 document.documentElement.style.setProperty('--v25-view-height',(vv?.height||window.innerHeight)+'px');
 const bottom=Math.min(viewport,nav?.getBoundingClientRect().top||viewport-60);
 const style=getComputedStyle(root);const available=Math.max(80,bottom-root.getBoundingClientRect().top-parseFloat(style.paddingTop||0)-parseFloat(style.paddingBottom||0)-8);
 const height=x=>x.getBoundingClientRect().height+parseFloat(getComputedStyle(x).marginTop||0)+parseFloat(getComputedStyle(x).marginBottom||0);
 let titleHeight=title?height(title)+4:0;
 const blocks=()=>[...root.children].filter(x=>x!==title&&!x.hidden&&getComputedStyle(x).display!=='none'&&!x.classList.contains('v23-pager'));
 const full=()=>blocks().reduce((n,x)=>n+height(x)+4,0)+titleHeight;
 // V26: daily funds always stay together on one page. Measure the actual
 // rendered bottom, rather than estimating extra gaps between every card.
 if(root.classList.contains('v28-money')){
  root.classList.remove('v24-fit-tighter','v24-short-viewport');
  root.classList.add('v26-single-funds');
  root.style.removeProperty('max-height');root.style.removeProperty('overflow-y');
  const fits=()=>root.getBoundingClientRect().bottom<=bottom-4;
  for(const gap of [12,11,10,9,8,7,6,5,4,3,2]){
   root.style.setProperty('--fund-space',gap+'px');
   if(fits())break;
  }
  // Do not hide information on an exceptionally short viewport or with many cards.
  if(!fits()){
   root.style.maxHeight=Math.max(80,bottom-root.getBoundingClientRect().top-4)+'px';
   root.style.overflowY='auto';
  }
  v23FitIndex=0;v23MoneyStyle(root);return;
 }
 root.classList.remove('v26-single-funds');root.style.removeProperty('max-height');root.style.removeProperty('overflow-y');
 if(full()>available){
  // Break long credit owner groups into individual cards, retaining the original edit/add buttons.
  for(const group of [...root.querySelectorAll(':scope > .portfolio-credit')]){const list=group.querySelector('.portfolio-list'),head=group.querySelector('.portfolio-head'),items=[...list.querySelectorAll(':scope > .debt-item')];if(items.length<2)continue;const name=head.querySelector('span').textContent;let prev=group;for(const item of items.slice(1)){const marker=document.createComment('credit position');item.before(marker);const g=document.createElement('section');g.dataset.v25Split='1';g._v25Original={marker,item};g.className='portfolio-owner portfolio-debt portfolio-credit';const h=document.createElement('div');h.className='portfolio-head';h.textContent=name;const l=document.createElement('div');l.className='portfolio-list';l.append(item);g.append(h,l);prev.after(g);prev=g;} }
  // An owner with many cards gets additional one-screen settings pages instead of hidden rows.
  for(const group of [...root.querySelectorAll(':scope > .fund-owner-card')]){if(height(group)<=available-titleHeight-43)continue;const name=group.querySelector('.fund-owner-head > strong')?.textContent||'';let prev=group;for(const setting of [...group.querySelectorAll(':scope > .daily-card-setting')]){const wrap=document.createElement('div');wrap.className='v23-card-setting-block';const marker=document.createComment('card position');setting.before(marker);wrap.dataset.v25Split='1';wrap._v25Original={marker,item:setting};const h=document.createElement('strong');h.textContent=name+'・信用卡';wrap.append(h,setting);prev.after(wrap);prev=wrap;}}
  if(root.classList.contains('v24-daily-funds')){
    for(const group of [...root.querySelectorAll(':scope > .fund-owner-card')]){
      if(height(group)<=available-titleHeight-43)continue;
      const rent=group.querySelector(':scope > .fund-rent-row');if(!rent)continue;
      const wrap=document.createElement('div');wrap.className='v23-card-setting-block';const marker=document.createComment('rent position');rent.before(marker);wrap.dataset.v25Split='1';wrap._v25Original={marker,item:rent};const head=document.createElement('strong');head.textContent=group.querySelector('.fund-owner-head > strong')?.textContent||'';wrap.append(head,rent);group.after(wrap);
    }
  }
  // Split a very large comparison summary into individual result rows, if necessary.
  const sum=fEl('compareSummaryArea');if(root===page&&sum&&height(sum)>available-43){const card=sum.querySelector('.compare-card');if(card){let prev=sum;for(const child of [...card.children].slice(3)){const wrap=document.createElement('div');wrap.className='compare-card v23-summary-part';const marker=document.createComment('comparison position');child.before(marker);wrap.dataset.v25Split='1';wrap._v25Original={marker,item:child};wrap.append(child);prev.after(wrap);prev=wrap;}}}
 }
 let items=blocks();let pages=[items];
 if(full()>available){const cap=Math.max(40,available-titleHeight-42);pages=[];let group=[],used=0;for(const x of items){let h=height(x)+4;if(h>cap&&!root.classList.contains('v24-daily-funds')){x.style.zoom=String(Math.max(.1,(cap-4)/Math.max(1,h)));x.dataset.v23Zoom='1';h=height(x)+4;}if(group.length&&used+h>cap){pages.push(group);group=[];used=0;}group.push(x);used+=h;}if(group.length)pages.push(group);}
 if(!pages.length)pages=[[]];root.classList.toggle('v24-short-viewport',root.classList.contains('v24-daily-funds')&&pages.some(p=>p.some(x=>height(x)+4+titleHeight+(pages.length>1?42:0)>available)));v23FitIndex=Math.min(v23FitIndex,pages.length-1);
 const pager=document.createElement('div');pager.className='v23-pager';const prev=document.createElement('button'),next=document.createElement('button'),info=document.createElement('span');prev.type=next.type='button';prev.textContent='上一頁';next.textContent='下一頁';pager.append(prev,info,next);
 const show=()=>{const active=new Set(pages[v23FitIndex]);for(const x of items)x.classList.toggle('v23-page-hidden',!active.has(x));prev.disabled=v23FitIndex===0;next.disabled=v23FitIndex===pages.length-1;info.textContent=`${v23FitIndex+1} / ${pages.length}`;};prev.onclick=()=>{if(v23FitIndex>0){v23FitIndex--;show();}};next.onclick=()=>{if(v23FitIndex<pages.length-1){v23FitIndex++;show();}};if(pages.length>1)root.append(pager);show();v23MoneyStyle(root);
}
const v23Funds=renderFundsOverview;renderFundsOverview=function(...a){v23Funds(...a);const el=fEl('fundsOverview');el.classList.toggle('v23-loan',currentLedgerName()===LOAN_LEDGER);v23MoneyStyle(el);v23Schedule();};
const v23Fund=renderFundPanel;renderFundPanel=function(...a){v23Fund(...a);v23MoneyStyle(fEl('fundPanel'));v23Schedule();};
const v23Finance=renderFinancePanel;renderFinancePanel=function(...a){v23Finance(...a);const el=fEl('financePanel');if(isStockLedger()){el.classList.remove('v28-money','v26-single-funds','v23-fit-root');el.style.removeProperty('max-height');el.style.removeProperty('overflow-y');el.style.removeProperty('--fund-space');}v23MoneyStyle(el);v23Schedule();};
const v23Insights=renderFinanceInsights;renderFinanceInsights=function(...a){v23Insights(...a);v23MoneyStyle(fEl('financeInsights'));};
const v23Compare=window.renderComparePage;window.renderComparePage=function(...a){const page=fEl('page-compare');page.querySelectorAll(':scope > .v23-summary-part,:scope > .v23-pager').forEach(x=>x.remove());page.querySelectorAll('.v23-page-hidden').forEach(x=>x.classList.remove('v23-page-hidden'));v23Compare(...a);v23Schedule();};
window.addEventListener('resize',v23Schedule);window.visualViewport?.addEventListener('resize',v23Schedule);document.querySelector('.bottom-nav').addEventListener('click',v23Schedule);fEl('settingsBtn').addEventListener('click',v23Schedule);document.addEventListener('DOMContentLoaded',v23Schedule);
// Observe only dialog/status changes; no network reads or recursive layout mutations.
const v23DialogObserver=new MutationObserver(records=>{for(const r of records){const d=r.target.nodeType===1?r.target.closest('dialog'):r.target.parentElement?.closest('dialog');if(d&&d.open)v23MoneyStyle(d);}});
for(const d of document.querySelectorAll('dialog'))v23DialogObserver.observe(d,{childList:true,subtree:true,attributes:true,attributeFilter:['open'],characterData:true});
const v23StatusObserver=new MutationObserver(v23Schedule);v23StatusObserver.observe(fEl('syncStatus'),{childList:true,subtree:true,characterData:true});
