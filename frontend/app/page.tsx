'use client';

import { useState, useRef, useEffect, useId, useCallback } from 'react';
import Link from 'next/link';
import ReactMarkdown, { type Components } from 'react-markdown';
import mermaid from 'mermaid';
import type { User } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabaseClient';
import WhiteboardDashboard from '@/components/WhiteboardDashboard';
import NoteWorkspace from '@/components/NoteWorkspace';
import PaywallModal from '@/components/PaywallModal';
import { API_BASE_URL, getAuthHeaders } from '@/lib/api';

mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'loose' });

function Mermaid({ chart }: { chart: string }) {
  const rawId = useId();
  const id = `mermaid-${rawId.replace(/[^a-zA-Z0-9]/g, '')}`;
  const [svg, setSvg] = useState('');
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // 先用 parse(suppressErrors:true) 預檢查；無效時回 false（而非噴錯 + 注入炸彈 SVG）
        const isValid = await mermaid.parse(chart, { suppressErrors: true });
        if (!isValid) {
          if (!cancelled) { setHasError(true); setSvg(''); }
          return;
        }
        const result = await mermaid.render(id, chart);
        // 最後防護：若 Mermaid 仍回傳錯誤圖示的 SVG，當作錯誤處理
        if (!result?.svg || /aria-roledescription="error"|class="error-icon"/.test(result.svg)) {
          if (!cancelled) { setHasError(true); setSvg(''); }
          return;
        }
        if (!cancelled) { setSvg(result.svg); setHasError(false); }
      } catch {
        if (!cancelled) { setHasError(true); setSvg(''); }
      }
    })();
    return () => { cancelled = true; };
  }, [chart, id]);

  if (hasError) {
    return (
      <div className="my-4">
        <div className="p-4 border border-red-300 bg-red-50 text-red-700 text-sm">
          ⚠️ 圖表語法有誤，已降級顯示為純文字。
        </div>
        <pre className="mt-2 border border-gray-300 bg-gray-50 p-3 text-xs overflow-x-auto">
          <code>{chart}</code>
        </pre>
      </div>
    );
  }
  if (!svg) return <div className="my-4 text-sm text-gray-500">圖表繪製中...</div>;
  return <div className="my-4 flex justify-center border border-gray-200 bg-white p-3 overflow-x-auto" dangerouslySetInnerHTML={{ __html: svg }} />;
}

interface Message { role: 'user' | 'assistant'; content: string; }
interface CourseModule {
  module_title: string;
  detailed_content: string;
  key_takeaways: string | string[];
}
interface CourseData {
  course_title: string;
  introduction: string;
  modules: CourseModule[];
  conclusion: string;
  next_learning_steps: string;
  references?: string[];
}
interface SuggestedCourse {
  course_id: string;
  title: string;
  description: string;
  status: 'pending' | 'generating' | 'completed';
  // 只有從歷史載入、或剛生成完才會有；指向 courses 表的 PK，TA chat 與 references 都靠它
  db_course_id?: string;
}
interface PlanStep {
  step_number: number;
  title: string;
  description: string;
  suggested_courses: SuggestedCourse[];
}
interface LearningPlanResponse {
  plan_id: string;
  topic: string;
  steps: PlanStep[];
}
// 歷史計畫：跟 LearningPlanResponse 同形狀，多個 created_at
interface HistoryPlan extends LearningPlanResponse {
  created_at: string;
}
interface GeneratedSubCourse {
  // DB courses 表的真正 id；TA chat 與 references 都綁在這個 id
  db_course_id: string;
  course_data: CourseData;
  markdown: string;
}
const INITIAL_CONSULTANT_MSG: Message = {
  role: 'assistant',
  content: '你好，我是課程企劃顧問。你想學習什麼新知識或技能？我們可以先討論一下課綱。',
};
const INITIAL_TA_MSG: Message = {
  role: 'assistant',
  content: '你好，我是隨堂助教。閱讀左側講義時有任何疑問，請隨時問我。',
};

const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children, ...props }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline hover:bg-black hover:text-white"
      {...props}
    >
      {children}
    </a>
  ),
  code: ({ className, children, ...props }) => {
    const match = /language-(\w+)/.exec(className || '');
    const lang = match?.[1];
    const raw = String(children).replace(/\n$/, '');
    if (lang === 'mermaid') {
      return <Mermaid chart={raw} />;
    }
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  },
};

export default function CourseBuilder() {
  const [phase, setPhase] = useState<'chat' | 'course'>('chat');
  const [isLoading, setIsLoading] = useState(false);
  const [loadingText, setLoadingText] = useState('思考中...');

  const [messages, setMessages] = useState<Message[]>([INITIAL_CONSULTANT_MSG]);
  const [inputValue, setInputValue] = useState('');

  // 課綱面板狀態
  const [isSyllabusPanelOpen, setIsSyllabusPanelOpen] = useState(false);
  const [courseTopic, setCourseTopic] = useState('');
  const [chapters, setChapters] = useState<{ id: number; title: string }[]>([{ id: 1, title: '' }]);
  const [teachingStyle, setTeachingStyle] = useState('條理');

  const [courseData, setCourseData] = useState<CourseData | null>(null);
  const [courseId, setCourseId] = useState<string | null>(null);
  const [markdownContent, setMarkdownContent] = useState('');

  // 生成模式：course = 既有單堂課程流程；plan = 新的完整學習計畫
  const [builderMode, setBuilderMode] = useState<'course' | 'plan'>('course');
  const [planTopic, setPlanTopic] = useState('');
  const [learningPlan, setLearningPlan] = useState<LearningPlanResponse | null>(null);
  // 子課程：plan_course_id → 生成後的 DB id 與內容（plan 是 transient，DB id 是真實 courses 行）
  const [subCourseStore, setSubCourseStore] = useState<Record<string, GeneratedSubCourse>>({});

  // 頂層視圖切換
  const [currentView, setCurrentView] = useState<'courses' | 'whiteboards'>('courses');
  const [selectedWhiteboardId, setSelectedWhiteboardId] = useState<string | null>(null);

  // 歷史紀錄
  interface HistoryItem { id: string; course_title: string; created_at: string; }
  const [historyCourses, setHistoryCourses] = useState<HistoryItem[]>([]);
  const [historyPlans, setHistoryPlans] = useState<HistoryPlan[]>([]);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  // 側邊欄頁籤：course = 既有單堂課程歷史；plan = 學習計畫歷史
  const [historyTab, setHistoryTab] = useState<'course' | 'plan'>('course');

  // Auth
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  // 頁面剛載入時無法立即知道有沒有 session，會先 true 顯示載入畫面避免「登入狀態 → 登入頁」的閃爍。
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  // 登入頁的「我已閱讀並同意服務條款」勾選狀態。未勾選 → 登入按鈕 disabled。
  const [agreedToTerms, setAgreedToTerms] = useState(false);

  // 使用者方案狀態
  interface UserPlan { is_premium: boolean; course_count: number; free_limit: number; }
  const [userPlan, setUserPlan] = useState<UserPlan | null>(null);
  const [isPaywallOpen, setIsPaywallOpen] = useState(false);

  const handleSignIn = async () => {
    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo:
          typeof window !== 'undefined'
            ? `${window.location.origin}/auth/callback`
            : undefined,
      },
    });
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    setHistoryCourses([]);
  };

  const handleUpgrade = async () => {
    const headers = await getAuthHeaders();
    if (!headers) { alert('請先登入再升級'); return; }
    try {
      const res = await fetch(`${API_BASE_URL}/api/create-newebpay-order`, {
        method: 'POST',
        headers,
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.detail || `HTTP ${res.status}`);
      }
      const { action_url, MerchantID, TradeInfo, TradeSha, Version }: {
        action_url: string;
        MerchantID: string;
        TradeInfo: string;
        TradeSha: string;
        Version: string;
      } = await res.json();

      // 動態建立隱藏表單 → submit 跳轉藍新金流（藍新只認這 4 個 input；URL 由後端決定，切換測試/正式環境只要改後端 env）
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = action_url;
      form.style.display = 'none';
      const fields: Record<string, string> = { MerchantID, TradeInfo, TradeSha, Version };
      Object.entries(fields).forEach(([k, v]) => {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = k;
        input.value = v;
        form.appendChild(input);
      });
      document.body.appendChild(form);
      form.submit();
    } catch (err: unknown) {
      console.error(err);
      const msg = err instanceof Error ? err.message : String(err);
      alert(`建立訂單失敗：${msg}`);
    }
  };
  const [showAssistant, setShowAssistant] = useState(true);
  const [taMessages, setTaMessages] = useState<Message[]>([INITIAL_TA_MSG]);
  const [taInput, setTaInput] = useState('');

  const chatEndRef = useRef<HTMLDivElement>(null);
  const taChatEndRef = useRef<HTMLDivElement>(null);
  const chatFileInputRef = useRef<HTMLInputElement>(null);
  const syllabusFileInputRef = useRef<HTMLInputElement>(null);
  // 目前進行中的串流；切換對話 / 組件卸載時用來取消，避免伺服端持續生成。
  const streamAbortRef = useRef<AbortController | null>(null);

  // 元件卸載時取消任何尚在進行的串流
  useEffect(() => {
    const ref = streamAbortRef;
    return () => { ref.current?.abort(); };
  }, []);

  const isAbortError = (err: unknown): boolean =>
    err instanceof DOMException && err.name === 'AbortError';

  // 上傳檔案（聊天／課綱面板各一）
  const [selectedChatFile, setSelectedChatFile] = useState<File | null>(null);
  const [selectedSyllabusFile, setSelectedSyllabusFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState('');

  const clearChatFile = () => {
    setSelectedChatFile(null);
    if (chatFileInputRef.current) chatFileInputRef.current.value = '';
  };
  const clearSyllabusFile = () => {
    setSelectedSyllabusFile(null);
    if (syllabusFileInputRef.current) syllabusFileInputRef.current.value = '';
  };

  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);
  useEffect(() => { taChatEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [taMessages]);

  const fetchUserPlan = useCallback(async () => {
    const headers = await getAuthHeaders();
    if (!headers) return;
    try {
      const res = await fetch(`${API_BASE_URL}/api/user/plan`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: UserPlan = await res.json();
      setUserPlan(data);
    } catch (err) {
      console.error('讀取方案狀態失敗', err);
    }
  }, []);

  const fetchHistoryCourses = useCallback(async () => {
    const headers = await getAuthHeaders();
    if (!headers) return;
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: HistoryItem[] = await res.json();
      setHistoryCourses(data);
    } catch (err) {
      console.error('讀取歷史紀錄失敗', err);
    }
  }, []);

  const fetchHistoryPlans = useCallback(async () => {
    const headers = await getAuthHeaders();
    if (!headers) return;
    try {
      const res = await fetch(`${API_BASE_URL}/api/get-user-plans`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: HistoryPlan[] = await res.json();
      setHistoryPlans(data);
    } catch (err) {
      console.error('讀取學習計畫歷史失敗', err);
    }
  }, []);

  // 攔截所有會帶付費 gate 的 API：後端回 403 + FREE_LIMIT_REACHED / PREMIUM_FEATURE_* 時自動開 paywall。
  // 回 true 代表已經處理，呼叫端應儘早 return。用 res.clone() 以免吃掉 body。
  const openPaywallIfGated = async (res: Response): Promise<boolean> => {
    if (res.status !== 403) return false;
    const payload = await res
      .clone()
      .json()
      .catch(() => ({} as { detail?: unknown }));
    const code = typeof payload?.detail === 'string' ? payload.detail : '';
    if (code === 'FREE_LIMIT_REACHED' || code.startsWith('PREMIUM_FEATURE_')) {
      fetchUserPlan();
      setIsPaywallOpen(true);
      return true;
    }
    return false;
  };

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setCurrentUser(data.session?.user ?? null);
      setIsAuthChecking(false);
    });
    // onAuthStateChange 也可能搶先觸發（例如 OAuth 剛回來時），兩個 handler 任一個結束都視為檢查完畢。
    const { data: authListener } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setCurrentUser(newSession?.user ?? null);
      setIsAuthChecking(false);
    });
    return () => { authListener.subscription.unsubscribe(); };
  }, []);

  useEffect(() => {
    if (currentUser) {
      fetchHistoryCourses();
      fetchHistoryPlans();
      fetchUserPlan();
    } else {
      setHistoryCourses([]);
      setHistoryPlans([]);
      setUserPlan(null);
    }
  }, [currentUser, fetchHistoryCourses, fetchHistoryPlans, fetchUserPlan]);

  const handleGenerateTextNote = async () => {
    // 公測期間：所有已登入使用者皆可使用，後端 /to-note 已移除 require_premium
    if (!courseId) return;
    const headers = await getAuthHeaders();
    if (!headers) return;
    setIsLoading(true);
    setLoadingText('AI 助教正在為您萃取課程精華...');
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses/${courseId}/to-note`, {
        method: 'POST',
        headers,
      });
      if (await openPaywallIfGated(res)) return;
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.detail || `HTTP ${res.status}`);
      }
      const data = await res.json();
      setCurrentView('whiteboards');
      setSelectedWhiteboardId(data.whiteboard_id);
    } catch (err: unknown) {
      console.error(err);
      const msg = err instanceof Error ? err.message : String(err);
      alert(`生成失敗：${msg}`);
    } finally {
      setIsLoading(false);
    }
  };

  const deleteCourse = async (id: string, title: string) => {
    if (!confirm(`確定要刪除「${title || '(未命名課程)'}」嗎？此操作無法復原。`)) return;
    const headers = await getAuthHeaders();
    if (!headers) return;
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses/${id}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.detail || `HTTP ${res.status}`);
      }
      setHistoryCourses((prev) => prev.filter((c) => c.id !== id));
      // 若刪到的剛好是當前顯示的課程，退回聊天階段
      if (courseId === id) handleReset();
      fetchUserPlan();
    } catch (err: unknown) {
      console.error(err);
      const msg = err instanceof Error ? err.message : String(err);
      alert(`刪除失敗：${msg}`);
    }
  };

  const loadCourse = async (courseId: string) => {
    const headers = await getAuthHeaders();
    if (!headers) return;
    setIsLoading(true);
    setLoadingText('讀取歷史課程中...');
    try {
      const res = await fetch(`${API_BASE_URL}/api/courses/${courseId}`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setCourseData(data.course_data);
      setCourseId(data.id ?? null);
      setMarkdownContent(data.markdown || '');
      setTaMessages([INITIAL_TA_MSG]);
      setPhase('course');
      setIsHistoryOpen(false);
    } catch (err) {
      console.error(err);
      alert('讀取課程失敗');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSendMessage = async () => {
    const prompt = inputValue.trim();
    if (!prompt || isLoading) return;
    const userMsg: Message = { role: 'user', content: prompt };
    const baseMessages = [...messages, userMsg];
    setMessages([...baseMessages, { role: 'assistant', content: '' }]);
    setInputValue('');
    setIsLoading(true);
    setLoadingText('顧問思考中...');
    // 若前一次串流還沒結束就中止，避免兩個串流競爭覆蓋同一個 message
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    try {
      const headers = await getAuthHeaders();
      if (!headers) { setIsLoading(false); return; }
      const form = new FormData();
      form.append('messages', JSON.stringify(baseMessages));
      form.append('new_prompt', prompt);
      if (selectedChatFile) form.append('file', selectedChatFile);
      const res = await fetch(`${API_BASE_URL}/api/chat`, {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal,
      });
      if (await openPaywallIfGated(res)) {
        setMessages(baseMessages); // 丟掉剛加進去的空氣泡
        return;
      }
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let accumulated = '';
      let firstChunk = true;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
        if (firstChunk) { setIsLoading(false); firstChunk = false; }
        setMessages([...baseMessages, { role: 'assistant', content: accumulated }]);
      }
      accumulated += decoder.decode();
      setMessages([...baseMessages, { role: 'assistant', content: accumulated || '（沒有回覆）' }]);
      clearChatFile();
    } catch (err) {
      if (isAbortError(err)) return; // 使用者主動取消（切換對話 / 離開頁面），不要蓋錯誤訊息
      console.error(err);
      setMessages([...baseMessages, { role: 'assistant', content: '連線失敗，請稍後再試或聯繫客服。' }]);
    } finally {
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      setIsLoading(false);
    }
  };

  const addChapter = () => {
    setChapters((prev) => [...prev, { id: (prev[prev.length - 1]?.id ?? 0) + 1, title: '' }]);
  };

  const removeChapter = (id: number) => {
    setChapters((prev) => (prev.length <= 1 ? prev : prev.filter((c) => c.id !== id)));
  };

  const updateChapter = (id: number, title: string) => {
    setChapters((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c)));
  };

  // 切換單一子課程的 status（與選擇性綁定 db_course_id），但不弄壞 learningPlan 的不可變性
  const updateSuggestedCourseStatus = useCallback(
    (courseId: string, status: SuggestedCourse['status'], dbCourseId?: string) => {
      setLearningPlan((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          steps: prev.steps.map((s) => ({
            ...s,
            suggested_courses: s.suggested_courses.map((c) =>
              c.course_id === courseId
                ? { ...c, status, ...(dbCourseId !== undefined ? { db_course_id: dbCourseId } : {}) }
                : c
            ),
          })),
        };
      });
    },
    []
  );

  // 把一份已生成的子課程「打開」—— 重用既有單堂課程畫面
  // （phase='course' + courseData/courseId/markdownContent → page.tsx 原本的 course viewer 自動渲染，
  //   含 ReactMarkdown、Mermaid、references、右側 TA 助教，且 TA RAG 綁 db_course_id）
  const openSubCourseInViewer = useCallback((entry: GeneratedSubCourse) => {
    setCourseData(entry.course_data);
    setCourseId(entry.db_course_id);
    setMarkdownContent(entry.markdown);
    setTaMessages([INITIAL_TA_MSG]);  // 切到新課程時重置助教對話
    setPhase('course');
  }, []);

  const handleGenerateSubCourse = async (
    course: SuggestedCourse,
    stepTitle: string
  ) => {
    if (!learningPlan) return;
    if (course.status === 'generating') return;

    // 已完成的情境有兩種：
    //   1) 本次 session 才剛生成 → subCourseStore 有 cache，秒開
    //   2) 從歷史載入計畫 → 沒 cache 但有 db_course_id → 用既有 loadCourse 從 DB 拉
    if (course.status === 'completed') {
      const cached = subCourseStore[course.course_id];
      if (cached) {
        openSubCourseInViewer(cached);
        return;
      }
      if (course.db_course_id) {
        await loadCourse(course.db_course_id);
        return;
      }
      // status 是 completed 卻沒有任何指標 → 退到重新生成（罕見、防呆）
    }
    updateSuggestedCourseStatus(course.course_id, 'generating');
    // 全頁 loading overlay 提示，因為這次會跑 30~60 秒（Tavily + Gemini + embeddings）
    setIsLoading(true);
    setLoadingText(`正在生成「${course.title}」並建構助教大腦...`);
    try {
      const headers = await getAuthHeaders();
      if (!headers) {
        updateSuggestedCourseStatus(course.course_id, 'pending');
        return;
      }
      const res = await fetch(`${API_BASE_URL}/api/generate-sub-course`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          course_id: course.course_id,
          course_title: course.title,
          current_step_title: stepTitle,
          full_plan_context: learningPlan,
        }),
      });
      // FREE_LIMIT_REACHED → 開 paywall，與 handleGenerateCourse 行為一致
      if (await openPaywallIfGated(res)) {
        updateSuggestedCourseStatus(course.course_id, 'pending');
        return;
      }
      if (res.status === 429) {
        const detail = await res.json().catch(() => ({}));
        alert(detail.detail || '請求過於頻繁，請稍後再試。');
        updateSuggestedCourseStatus(course.course_id, 'pending');
        return;
      }
      if (res.status === 502 || res.status === 503) {
        const detail = await res.json().catch(() => ({}));
        alert(detail.detail || '模型服務目前繁忙或回應格式錯誤，請稍後再試。');
        updateSuggestedCourseStatus(course.course_id, 'pending');
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: {
        course_id: string | null;
        plan_course_id: string;
        course_data: CourseData;
        markdown: string;
      } = await res.json();

      // db 寫失敗就拿不到 course_id（後端容錯設計），這種情況 TA chat 不會 work，但講義仍可看
      if (!data.course_id) {
        alert('課程已生成，但儲存到資料庫失敗，AI 助教暫時無法使用。');
      }
      const entry: GeneratedSubCourse = {
        db_course_id: data.course_id || '',
        course_data: data.course_data,
        markdown: data.markdown,
      };
      setSubCourseStore((prev) => ({ ...prev, [course.course_id]: entry }));
      updateSuggestedCourseStatus(course.course_id, 'completed', entry.db_course_id);
      openSubCourseInViewer(entry);
      // 新課程出現在歷史列表 & 額度 +1
      fetchHistoryCourses();
      fetchUserPlan();
    } catch (err) {
      console.error(err);
      alert('生成課程失敗，請稍後再試。');
      updateSuggestedCourseStatus(course.course_id, 'pending');
    } finally {
      setIsLoading(false);
    }
  };

  const handleGeneratePlan = async () => {
    const topic = planTopic.trim();
    if (!topic) return;
    setIsLoading(true);
    setLoadingText(`正在規劃「${topic}」的完整學習藍圖...`);
    try {
      const headers = await getAuthHeaders();
      if (!headers) { setIsLoading(false); return; }
      const res = await fetch(`${API_BASE_URL}/api/generate-plan`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic }),
      });
      if (res.status === 429) {
        const detail = await res.json().catch(() => ({}));
        alert(detail.detail || '請求過於頻繁，請稍後再試。');
        return;
      }
      if (res.status === 502 || res.status === 503) {
        const detail = await res.json().catch(() => ({}));
        alert(detail.detail || '模型服務目前繁忙或回應格式錯誤，請稍後再試。');
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: LearningPlanResponse = await res.json();
      setLearningPlan(data);
      // 新計畫立刻反映到歷史側欄
      fetchHistoryPlans();
    } catch (err) {
      console.error(err);
      alert('生成學習計畫失敗');
    } finally {
      setIsLoading(false);
    }
  };

  // 從歷史側欄載入一個既有計畫到 plan builder
  const loadPlan = (planFromHistory: HistoryPlan) => {
    // 已生成過的子課程 cache 屬於前一個計畫，切換時清掉避免錯誤對映
    setSubCourseStore({});
    setLearningPlan({
      plan_id: planFromHistory.plan_id,
      topic: planFromHistory.topic,
      steps: planFromHistory.steps,
    });
    setPlanTopic('');
    setBuilderMode('plan');
    setPhase('chat');
    setIsHistoryOpen(false);
  };

  const deletePlan = async (planId: string, topic: string) => {
    if (!confirm(`確定刪除計畫「${topic}」？（其下子課程不會被刪除）`)) return;
    try {
      const headers = await getAuthHeaders();
      if (!headers) return;
      const res = await fetch(`${API_BASE_URL}/api/learning-plans/${planId}`, {
        method: 'DELETE',
        headers,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // 樂觀刪除：直接從 list 移除，不再 round-trip 一次
      setHistoryPlans((prev) => prev.filter((p) => p.plan_id !== planId));
      // 如果使用者目前正在看這個計畫，清掉
      if (learningPlan?.plan_id === planId) {
        setLearningPlan(null);
        setSubCourseStore({});
      }
    } catch (err) {
      console.error('刪除計畫失敗', err);
      alert('刪除失敗，請稍後再試。');
    }
  };

  const handleGenerateCourse = async () => {
    const validChapters = chapters.map((c) => c.title.trim()).filter(Boolean);
    if (!courseTopic.trim() || validChapters.length === 0) return;
    const syllabus =
      `主題：${courseTopic.trim()}\n` +
      validChapters.map((t, i) => `第${i + 1}章：${t}`).join('\n');
    setIsLoading(true); setLoadingText('正在依據您的課綱與風格撰寫講義，並建構助教大腦...');
    try {
      const headers = await getAuthHeaders();
      if (!headers) { setIsLoading(false); return; }
      const form = new FormData();
      form.append('syllabus', syllabus);
      form.append('teaching_style', teachingStyle);
      if (selectedSyllabusFile) form.append('file', selectedSyllabusFile);
      // 公測期間：所有已登入使用者皆可送出 video_url
      if (videoUrl.trim()) {
        form.append('video_url', videoUrl.trim());
      }
      const res = await fetch(`${API_BASE_URL}/api/generate-course`, {
        method: 'POST',
        headers,
        body: form,
      });
      if (await openPaywallIfGated(res)) {
        // FREE_LIMIT_REACHED 或 PREMIUM_FEATURE_FILE_UPLOAD：關掉課綱面板並開 paywall
        setIsLoading(false);
        setIsSyllabusPanelOpen(false);
        return;
      }
      if (res.status === 503 || res.status === 502) {
        // 503：Gemini 真的繁忙；502：Gemini 回了無效 JSON。對使用者來說「重試」就對了
        const detail = await res.json().catch(() => ({}));
        alert(detail.detail || '模型服務目前繁忙或回應格式錯誤，請稍後再試。');
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.course_data) {
        setCourseData(data.course_data);
        setCourseId(data.course_id ?? null);
        setMarkdownContent(data.markdown);
        setIsSyllabusPanelOpen(false);
        setPhase('course');
        clearSyllabusFile();
        setVideoUrl('');
        fetchHistoryCourses();
        fetchUserPlan();
      }
    } catch (err) {
      console.error(err);
      alert("生成課程失敗");
    } finally { setIsLoading(false); }
  };

  const handleTaMessage = async () => {
    const question = taInput.trim();
    if (!question || isLoading) return;
    const userMsg: Message = { role: 'user', content: question };
    const baseTaMessages = [...taMessages, userMsg];
    setTaMessages([...baseTaMessages, { role: 'assistant', content: '' }]);
    setTaInput('');
    setIsLoading(true);
    setLoadingText('助教查閱講義中...');
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    try {
      const headers = await getAuthHeaders();
      if (!headers) { setIsLoading(false); return; }
      const res = await fetch(`${API_BASE_URL}/api/ta-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ question, course_id: courseId, history: baseTaMessages }),
        signal: controller.signal,
      });
      if (await openPaywallIfGated(res)) {
        setTaMessages(baseTaMessages);
        return;
      }
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let accumulated = '';
      let firstChunk = true;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
        if (firstChunk) { setIsLoading(false); firstChunk = false; }
        setTaMessages([...baseTaMessages, { role: 'assistant', content: accumulated }]);
      }
      accumulated += decoder.decode();
      setTaMessages([...baseTaMessages, { role: 'assistant', content: accumulated || '（沒有回覆）' }]);
    } catch (err) {
      if (isAbortError(err)) return;
      console.error(err);
      setTaMessages([...baseTaMessages, { role: 'assistant', content: '⚠️ 助教連線失敗。' }]);
    } finally {
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      setIsLoading(false);
    }
  };

  const handleReset = () => {
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    setPhase('chat');
    setMessages([INITIAL_CONSULTANT_MSG]);
    setCourseTopic('');
    setChapters([{ id: 1, title: '' }]);
    setTeachingStyle('條理');
    setVideoUrl('');
    setIsSyllabusPanelOpen(false);
    setCourseData(null); setCourseId(null); setMarkdownContent(''); setTaMessages([INITIAL_TA_MSG]);
  };

  // === 驗證身分中：避免閃爍出登入頁，顯示滿版 loading ===
  if (isAuthChecking) {
    return (
      <div className="min-h-screen bg-white text-black font-sans flex flex-col items-center justify-center">
        <div className="w-12 h-12 border-4 border-black border-t-transparent rounded-full animate-spin mb-4"></div>
        <p className="font-bold text-lg">正在驗證身分...</p>
      </div>
    );
  }

  // === 未登入：強制導到專屬登入畫面，完全不渲染主 UI ===
  if (!currentUser) {
    return (
      <div className="min-h-screen bg-white text-black font-sans flex flex-col selection:bg-black selection:text-white">
        <main className="flex-1 flex flex-col">
          {/* Hero / 登入 */}
          <section className="flex items-center justify-center px-4 md:px-8 py-16 md:py-24">
            <div className="max-w-md w-full text-center space-y-6 border-2 border-black p-8 md:p-12 shadow-[6px_6px_0_0_rgba(0,0,0,1)]">
              <h1 className="text-3xl md:text-4xl font-bold tracking-wider">專屬課程建構室</h1>
              <p className="text-sm md:text-base text-gray-700 leading-relaxed">
                請先登入以開始規劃您的專屬課程與 AI 助教
              </p>

              {/* 同意條款勾選：必勾才能啟用登入按鈕。
                  e.stopPropagation 防止點擊「服務條款」連結時順便切換 checkbox（label htmlFor 預設會代為觸發）。 */}
              <div className="flex items-start gap-2 text-sm text-left leading-relaxed">
                <input
                  id="agree-tos"
                  type="checkbox"
                  checked={agreedToTerms}
                  onChange={(e) => setAgreedToTerms(e.target.checked)}
                  className="mt-1 cursor-pointer accent-black"
                />
                <label htmlFor="agree-tos" className="cursor-pointer">
                  我已閱讀並同意{' '}
                  <Link
                    href="/terms"
                    target="_blank"
                    onClick={(e) => e.stopPropagation()}
                    className="underline font-bold hover:bg-black hover:text-white"
                  >
                    服務條款
                  </Link>
                  {' '}與{' '}
                  <Link
                    href="/privacy"
                    target="_blank"
                    onClick={(e) => e.stopPropagation()}
                    className="underline font-bold hover:bg-black hover:text-white"
                  >
                    隱私權政策
                  </Link>
                </label>
              </div>

              <button
                onClick={handleSignIn}
                disabled={!agreedToTerms}
                className="w-full border-2 border-black bg-black text-white px-6 py-3 text-base font-bold hover:bg-gray-800 transition disabled:opacity-40 disabled:cursor-not-allowed"
                title={!agreedToTerms ? '請先勾選同意服務條款' : undefined}
              >
                Google 登入
              </button>

              <a href="#pricing" className="block text-xs text-gray-500 hover:text-black underline underline-offset-4">
                查看定價方案 ↓
              </a>
            </div>
          </section>

          {/* 定價方案 */}
          <section id="pricing" className="border-t-2 border-black bg-gray-50 px-4 md:px-8 py-16 md:py-24">
            <div className="max-w-5xl mx-auto">
              <div className="text-center mb-12">
                <h2 className="text-3xl md:text-4xl font-bold tracking-wider mb-3">定價方案</h2>
                <p className="text-sm md:text-base text-gray-700">選擇適合你的方案，隨時可升級或取消</p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6 md:gap-8 max-w-3xl mx-auto">
                {/* Free */}
                <div className="border-2 border-black bg-white p-6 md:p-8 flex flex-col shadow-[4px_4px_0_0_rgba(0,0,0,1)]">
                  <h3 className="text-2xl font-bold">免費版</h3>
                  <p className="text-sm text-gray-600 mt-1">適合輕度體驗</p>
                  <div className="flex items-baseline gap-2 mt-4 mb-6">
                    <span className="text-4xl font-bold">NT$ 0</span>
                    <span className="text-sm text-gray-500">/ 月</span>
                  </div>
                  <ul className="space-y-3 text-sm flex-1">
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>每月可生成 5 堂課程</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>基本 AI 課程顧問</span>
                    </li>
                    <li className="flex items-start gap-2 text-gray-400">
                      <span className="font-bold mt-0.5">✕</span>
                      <span>不支援檔案附加</span>
                    </li>
                    <li className="flex items-start gap-2 text-gray-400">
                      <span className="font-bold mt-0.5">✕</span>
                      <span>不支援 YouTube 影片參考</span>
                    </li>
                    <li className="flex items-start gap-2 text-gray-400">
                      <span className="font-bold mt-0.5">✕</span>
                      <span>不支援白板與筆記</span>
                    </li>
                    <li className="flex items-start gap-2 text-gray-400">
                      <span className="font-bold mt-0.5">✕</span>
                      <span>不支援隨堂 AI 助教</span>
                    </li>
                  </ul>
                </div>

                {/* Pro */}
                <div className="relative border-2 border-black bg-yellow-300 p-6 md:p-8 flex flex-col shadow-[4px_4px_0_0_rgba(0,0,0,1)]">
                  <div className="absolute -top-3 right-6 bg-black text-white px-3 py-1 text-xs font-bold tracking-wider">
                    推薦
                  </div>
                  <h3 className="text-2xl font-bold">專業版</h3>
                  <p className="text-sm text-gray-800 mt-1">解鎖完整功能</p>
                  <div className="flex items-baseline gap-2 mt-4 mb-6">
                    <span className="text-4xl font-bold">NT$ 300</span>
                    <span className="text-sm text-gray-700">/ 月</span>
                  </div>
                  <ul className="space-y-3 text-sm flex-1">
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>每月無限制生成課程</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>AI 課程顧問（含檔案附加）</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>YouTube 影片字幕參考</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>白板與 Markdown 筆記模式</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>隨堂 AI 助教（RAG 問答）</span>
                    </li>
                    <li className="flex items-start gap-2">
                      <span className="font-bold mt-0.5">✓</span>
                      <span>課程一鍵轉重點筆記</span>
                    </li>
                  </ul>
                </div>
              </div>

              <p className="text-center text-xs text-gray-500 mt-8">
                付款由藍新金流安全處理，支援信用卡。如需開立發票或退款，請來信客服。
              </p>
            </div>
          </section>
        </main>

        {/* Footer */}
        <footer className="border-t-2 border-black bg-white px-4 md:px-8 py-8">
          <div className="max-w-5xl mx-auto flex flex-col md:flex-row md:items-start md:justify-between gap-6 text-sm">
            <div className="text-center md:text-left">
              <p className="font-bold tracking-wider mb-2">客服聯絡資訊</p>
              <p className="text-gray-700">
                Email：
                <a
                  href="mailto:d94309793@gmail.com"
                  className="underline font-bold hover:bg-black hover:text-white"
                >
                  d94309793@gmail.com
                </a>
              </p>
              <p className="text-gray-700 mt-1">客服時間：週一至週五 09:00-18:00</p>
            </div>

            <nav
              aria-label="footer"
              className="flex items-center justify-center md:justify-end gap-4 text-gray-700"
            >
              <Link href="/privacy" className="hover:underline hover:text-black">
                隱私權政策
              </Link>
              <span aria-hidden="true" className="text-gray-300">|</span>
              <Link href="/terms" className="hover:underline hover:text-black">
                服務條款
              </Link>
            </nav>
          </div>

          <div className="max-w-5xl mx-auto mt-6 pt-4 border-t border-gray-200 text-center text-xs text-gray-500">
            © {new Date().getFullYear()} 專屬課程建構室. All rights reserved.
          </div>
        </footer>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white text-black font-sans selection:bg-black selection:text-white">
      <header className="border-b-2 border-black p-4 flex justify-between items-center sticky top-0 bg-white z-50">
        <div className="flex items-center gap-4">
          <h1 className="font-bold text-xl tracking-wider">專屬課程建構室</h1>
          <nav className="flex items-center border-2 border-black">
            <button
              onClick={() => { setCurrentView('courses'); setSelectedWhiteboardId(null); }}
              className={`px-3 py-1 text-sm font-bold transition ${currentView === 'courses' ? 'bg-black text-white' : 'hover:bg-gray-100'}`}
            >
              我的課程
            </button>
            <button
              onClick={() => setCurrentView('whiteboards')}
              className={`px-3 py-1 text-sm font-bold transition border-l-2 border-black ${currentView === 'whiteboards' ? 'bg-black text-white' : 'hover:bg-gray-100'}`}
            >
              我的筆記
            </button>
          </nav>
        </div>
        <div className="flex items-center gap-2">
          {/* 走到這裡代表已登入（未登入者在 early return 被導去專屬登入畫面），不需要再渲染登入按鈕 */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-600 hidden md:inline max-w-[160px] truncate" title={currentUser.email ?? ''}>
              {currentUser.email}
            </span>
            <span className="text-xs font-bold bg-green-200 text-black border-2 border-black px-2 py-1">
              🎉 免費公測中
            </span>
            <button
              onClick={handleSignOut}
              className="text-sm font-bold border border-black px-4 py-1 hover:bg-black hover:text-white transition"
            >
              登出
            </button>
          </div>
          {currentView === 'courses' && phase === 'course' && (
            <button
              onClick={() => setShowAssistant(!showAssistant)}
              className="text-sm font-bold border border-black px-4 py-1 hover:bg-black hover:text-white transition"
            >
              {showAssistant ? '隱藏助教' : '顯示助教'}
            </button>
          )}
          {currentView === 'courses' && (
            <>
              <button
                onClick={() => setIsHistoryOpen(true)}
                className="text-sm font-bold border border-black px-4 py-1 hover:bg-black hover:text-white transition"
              >
                歷史紀錄{historyCourses.length > 0 && ` (${historyCourses.length})`}
              </button>
              <button onClick={handleReset} className="text-sm font-bold border border-black px-4 py-1 hover:bg-black hover:text-white transition">重啟課程</button>
            </>
          )}
          {currentView === 'whiteboards' && selectedWhiteboardId && (
            <button
              onClick={() => setSelectedWhiteboardId(null)}
              className="text-sm font-bold border border-black px-4 py-1 hover:bg-black hover:text-white transition"
            >
              ← 返回列表
            </button>
          )}
        </div>
      </header>

      {/* ================= 歷史紀錄側邊欄 ================= */}
      {isHistoryOpen && (
        <>
          <div
            className="fixed inset-0 bg-black/30 z-[55]"
            onClick={() => setIsHistoryOpen(false)}
          />
          <aside className="fixed top-0 left-0 bottom-0 w-full md:w-[400px] bg-white border-r-2 border-black z-[60] flex flex-col shadow-[8px_0_24px_-8px_rgba(0,0,0,0.15)]">
            <div className="border-b-2 border-black p-4 flex justify-between items-center bg-black text-white shrink-0">
              <h2 className="font-bold tracking-wider">歷史紀錄</h2>
              <button
                onClick={() => setIsHistoryOpen(false)}
                className="text-sm font-bold border border-white px-3 py-1 hover:bg-white hover:text-black transition"
              >
                關閉
              </button>
            </div>

            {/* Tab：單堂課程 / 學習計畫 */}
            <div className="grid grid-cols-2 border-b-2 border-black shrink-0">
              <button
                type="button"
                onClick={() => setHistoryTab('course')}
                className={`p-3 font-bold text-sm transition ${historyTab === 'course' ? 'bg-black text-white' : 'bg-white text-black hover:bg-gray-100'}`}
              >
                📘 單堂課程{historyCourses.length > 0 && ` (${historyCourses.length})`}
              </button>
              <button
                type="button"
                onClick={() => setHistoryTab('plan')}
                className={`p-3 font-bold text-sm transition border-l-2 border-black ${historyTab === 'plan' ? 'bg-black text-white' : 'bg-white text-black hover:bg-gray-100'}`}
              >
                🗺️ 學習計畫{historyPlans.length > 0 && ` (${historyPlans.length})`}
              </button>
            </div>

            <div className="flex-1 overflow-y-auto">
              {historyTab === 'course' && (
                historyCourses.length === 0 ? (
                  <div className="p-6 text-center text-gray-500 text-sm">
                    尚無歷史紀錄<br />生成第一堂課後會顯示於此。
                  </div>
                ) : (
                  <ul>
                    {historyCourses.map((h) => (
                      <li key={h.id} className="border-b border-black flex">
                        <button
                          onClick={() => loadCourse(h.id)}
                          className="flex-1 text-left p-4 hover:bg-gray-100 transition"
                        >
                          <div className="font-bold line-clamp-2">{h.course_title || '(未命名課程)'}</div>
                          <div className="text-xs text-gray-500 mt-1 font-mono">
                            {new Date(h.created_at).toLocaleString('zh-TW', {
                              year: 'numeric', month: '2-digit', day: '2-digit',
                              hour: '2-digit', minute: '2-digit',
                            })}
                          </div>
                        </button>
                        <button
                          onClick={() => deleteCourse(h.id, h.course_title)}
                          className="shrink-0 px-4 border-l border-black text-sm font-bold text-red-600 hover:bg-red-600 hover:text-white transition"
                          aria-label="刪除課程"
                          title="刪除課程"
                        >
                          刪除
                        </button>
                      </li>
                    ))}
                  </ul>
                )
              )}

              {historyTab === 'plan' && (
                historyPlans.length === 0 ? (
                  <div className="p-6 text-center text-gray-500 text-sm">
                    尚無學習計畫<br />在「完整學習計畫」模式生成第一個後會顯示於此。
                  </div>
                ) : (
                  <ul>
                    {historyPlans.map((p) => (
                      <li key={p.plan_id} className="border-b border-black flex">
                        <button
                          onClick={() => loadPlan(p)}
                          className="flex-1 text-left p-4 hover:bg-gray-100 transition"
                        >
                          <div className="font-bold line-clamp-2">{p.topic || '(未命名計畫)'}</div>
                          <div className="text-xs text-gray-500 mt-1 font-mono flex items-center gap-2">
                            <span>{p.steps.length} 個階段</span>
                            <span className="text-gray-300">|</span>
                            <span>
                              {new Date(p.created_at).toLocaleString('zh-TW', {
                                year: 'numeric', month: '2-digit', day: '2-digit',
                                hour: '2-digit', minute: '2-digit',
                              })}
                            </span>
                          </div>
                        </button>
                        <button
                          onClick={() => deletePlan(p.plan_id, p.topic)}
                          className="shrink-0 px-4 border-l border-black text-sm font-bold text-red-600 hover:bg-red-600 hover:text-white transition"
                          aria-label="刪除計畫"
                          title="刪除計畫"
                        >
                          刪除
                        </button>
                      </li>
                    ))}
                  </ul>
                )
              )}
            </div>
            <div className="border-t-2 border-black p-3 shrink-0">
              <button
                onClick={historyTab === 'course' ? fetchHistoryCourses : fetchHistoryPlans}
                className="w-full border-2 border-black bg-white p-2 text-sm font-bold hover:bg-black hover:text-white transition"
              >
                重新整理
              </button>
            </div>
          </aside>
        </>
      )}

      <main className="max-w-6xl mx-auto p-4 md:p-8 pb-24 md:pb-20">
        {isLoading && (
          <div className="fixed inset-0 bg-white/80 backdrop-blur-sm z-50 flex flex-col items-center justify-center">
            <div className="w-12 h-12 border-4 border-black border-t-transparent rounded-full animate-spin mb-4"></div>
            <p className="font-bold text-lg animate-pulse">{loadingText}</p>
          </div>
        )}

        {/* ================= 階段一：聊天需求 / 學習計畫 ================= */}
        {currentView === 'courses' && phase === 'chat' && (
          <div className="flex flex-col h-[calc(100vh-140px)] max-w-4xl mx-auto">
            {/* Mode tab：單堂課程 vs 完整學習計畫 */}
            <div className="grid grid-cols-2 border-2 border-black mb-4 shrink-0">
              <button
                type="button"
                onClick={() => setBuilderMode('course')}
                className={`p-3 font-bold text-sm md:text-base transition ${builderMode === 'course' ? 'bg-black text-white' : 'bg-white text-black hover:bg-gray-100'}`}
              >
                單堂課程
              </button>
              <button
                type="button"
                onClick={() => setBuilderMode('plan')}
                className={`p-3 font-bold text-sm md:text-base transition border-l-2 border-black ${builderMode === 'plan' ? 'bg-black text-white' : 'bg-white text-black hover:bg-gray-100'}`}
              >
                完整學習計畫
              </button>
            </div>

            {builderMode === 'course' && (
            <>
            <div className="flex-1 overflow-y-auto pr-2 space-y-4">
              {messages.map((msg, i) => (
                <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div className={`max-w-[80%] border-2 border-black p-3 whitespace-pre-wrap leading-relaxed ${msg.role === 'user' ? 'bg-black text-white' : 'bg-white text-black'}`}>
                    {msg.content}
                  </div>
                </div>
              ))}
              <div ref={chatEndRef} />
            </div>

            <div className="mt-4 border-t-2 border-black pt-4 flex flex-col gap-2">
              {selectedChatFile && (
                <div className="flex items-center gap-2 text-sm border-2 border-black bg-gray-100 px-3 py-1">
                  <span className="font-mono">📎 {selectedChatFile.name}</span>
                  <span className="text-gray-500">({Math.round(selectedChatFile.size / 1024)} KB)</span>
                  <button
                    onClick={clearChatFile}
                    className="ml-auto font-bold hover:bg-black hover:text-white px-2"
                    aria-label="取消選取"
                  >
                    ✕
                  </button>
                </div>
              )}
              <div className="flex gap-2">
                <label className="border-2 border-black bg-white px-3 font-bold hover:bg-black hover:text-white transition cursor-pointer flex items-center" title="附加圖片或 PDF">
                  <input
                    ref={chatFileInputRef}
                    type="file"
                    accept="image/*,application/pdf"
                    className="hidden"
                    onChange={(e) => setSelectedChatFile(e.target.files?.[0] ?? null)}
                  />
                  📎
                </label>
                <input type="text" className="flex-1 border-2 border-black p-3 outline-none focus:bg-gray-50" placeholder="輸入您的需求..." value={inputValue} onChange={(e) => setInputValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSendMessage()} />
                <button onClick={handleSendMessage} className="border-2 border-black bg-white px-8 font-bold hover:bg-black hover:text-white transition">送出</button>
              </div>
              <button
                onClick={() => setIsSyllabusPanelOpen(true)}
                className="w-full border-2 border-black bg-black text-white p-3 font-bold hover:bg-gray-800 transition"
              >
                開啟課綱設定面板
              </button>
            </div>
            </>
            )}

            {builderMode === 'plan' && (
              <div className="flex-1 overflow-y-auto pr-2">
                {/* Input + Generate */}
                <div className="border-2 border-black bg-white p-4 md:p-6 space-y-3 mb-6 shadow-[4px_4px_0_0_rgba(0,0,0,1)]">
                  <label htmlFor="plan-topic" className="font-bold block text-base">
                    想學什麼？輸入一個主題，AI 會為你規劃 4-6 個循序漸進的階段
                  </label>
                  <input
                    id="plan-topic"
                    type="text"
                    value={planTopic}
                    onChange={(e) => setPlanTopic(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && planTopic.trim() && !isLoading) handleGeneratePlan(); }}
                    placeholder="例如：居家增肌、JavaScript 全端開發、第二外語德文..."
                    className="w-full border-2 border-black p-3 outline-none focus:bg-gray-50"
                    maxLength={200}
                  />
                  <button
                    type="button"
                    onClick={handleGeneratePlan}
                    disabled={!planTopic.trim() || isLoading}
                    className="w-full border-2 border-black bg-black text-white p-3 font-bold hover:bg-gray-800 transition disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isLoading ? '規劃中...' : '生成學習計畫'}
                  </button>
                </div>

                {/* Timeline 結果 */}
                {learningPlan && (
                  <section className="space-y-4">
                    <header className="border-b-2 border-black pb-3">
                      <p className="text-xs text-gray-500 mb-1 tracking-wider">學習藍圖</p>
                      <h2 className="text-2xl md:text-3xl font-bold leading-tight">
                        {learningPlan.topic}
                      </h2>
                      <p className="text-xs text-gray-500 mt-2">
                        共 {learningPlan.steps.length} 個階段
                      </p>
                    </header>

                    {/* Vertical Timeline */}
                    <div className="relative pl-14 pt-2">
                      {/* 中線 */}
                      <div
                        aria-hidden="true"
                        className="absolute left-5 top-4 bottom-4 w-0.5 bg-black"
                      />

                      {learningPlan.steps.map((step) => (
                        <div key={step.step_number} className="relative mb-6 last:mb-0">
                          {/* 編號圓圈 */}
                          <div
                            className="absolute -left-14 top-0 w-11 h-11 border-2 border-black bg-yellow-300 flex items-center justify-center font-bold text-lg shadow-[2px_2px_0_0_rgba(0,0,0,1)]"
                            aria-label={`第 ${step.step_number} 階段`}
                          >
                            {step.step_number}
                          </div>
                          {/* 卡片 */}
                          <article className="border-2 border-black bg-white p-4 md:p-5 shadow-[4px_4px_0_0_rgba(0,0,0,1)]">
                            <h3 className="font-bold text-lg mb-2">{step.title}</h3>
                            <p className="text-sm leading-relaxed text-gray-700 whitespace-pre-wrap">
                              {step.description}
                            </p>

                            {/* 子課程列表 */}
                            {step.suggested_courses && step.suggested_courses.length > 0 && (
                              <div className="mt-4 pt-4 border-t-2 border-dashed border-gray-300 space-y-2">
                                <p className="text-xs font-bold tracking-wider text-gray-500">
                                  建議子課程
                                </p>
                                {step.suggested_courses.map((course) => {
                                  const isGenerating = course.status === 'generating';
                                  const isCompleted = course.status === 'completed';
                                  return (
                                    <div
                                      key={course.course_id}
                                      className={`border-2 ${isCompleted ? 'border-black bg-green-50' : 'border-gray-300 bg-gray-50'} p-3 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 transition-colors`}
                                    >
                                      <div className="flex-1 min-w-0">
                                        <div className="flex items-center gap-2 mb-1">
                                          <span className="text-xs font-bold tracking-wider text-gray-500">
                                            單堂課程
                                          </span>
                                          {isCompleted && (
                                            <span className="text-xs font-bold text-green-700">
                                              ✓ 已完成
                                            </span>
                                          )}
                                        </div>
                                        <p className="font-bold text-sm">{course.title}</p>
                                        <p className="text-xs text-gray-600 mt-1 leading-relaxed">
                                          {course.description}
                                        </p>
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => handleGenerateSubCourse(course, step.title)}
                                        disabled={isGenerating}
                                        className={`shrink-0 border-2 border-black px-4 py-2 font-bold text-sm transition disabled:opacity-50 disabled:cursor-wait ${
                                          isCompleted
                                            ? 'bg-white text-black hover:bg-black hover:text-white'
                                            : 'bg-yellow-300 text-black hover:bg-yellow-400'
                                        }`}
                                        aria-label={isCompleted ? '查看課程' : '開始上課'}
                                      >
                                        {isGenerating ? (
                                          <span className="flex items-center gap-2">
                                            <span className="w-3 h-3 border-2 border-black border-t-transparent rounded-full animate-spin" />
                                            生成中
                                          </span>
                                        ) : isCompleted ? (
                                          '查看課程'
                                        ) : (
                                          '開始上課'
                                        )}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </article>
                        </div>
                      ))}
                    </div>

                    <p className="text-xs text-gray-500 text-center pt-4 border-t border-gray-200">
                      想針對某個階段深入學習？切換回「單堂課程」用該階段標題當主題即可。
                    </p>
                  </section>
                )}

                {!learningPlan && (
                  <div className="text-center text-sm text-gray-500 py-8">
                    在上方輸入想學習的主題，點擊「生成學習計畫」開始
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ================= 課綱設定側邊面板 (phase === 'chat' 時可開) ================= */}
        {currentView === 'courses' && phase === 'chat' && isSyllabusPanelOpen && (
          <aside className="fixed top-0 right-0 bottom-0 w-full md:w-[480px] lg:w-[520px] bg-white border-l-2 border-black z-[60] flex flex-col shadow-[-8px_0_24px_-8px_rgba(0,0,0,0.15)]">
            <div className="border-b-2 border-black p-4 flex justify-between items-center bg-black text-white shrink-0">
              <h2 className="font-bold tracking-wider">設定課程細節</h2>
              <button
                onClick={() => setIsSyllabusPanelOpen(false)}
                className="text-sm font-bold border border-white px-3 py-1 hover:bg-white hover:text-black transition"
              >
                關閉
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-6">
              {/* 1. 課程主題 */}
              <div className="space-y-2">
                <label className="font-bold block">1. 課程主題</label>
                <p className="text-xs text-gray-600">一句話描述這堂課要教什麼。</p>
                <input
                  type="text"
                  className="w-full border-2 border-black p-3 outline-none focus:bg-gray-50"
                  placeholder="例如：RESTful API 入門"
                  value={courseTopic}
                  onChange={(e) => setCourseTopic(e.target.value)}
                />
              </div>

              {/* 2. 章節清單 */}
              <div className="space-y-2">
                <label className="font-bold block">2. 課程章節</label>
                <p className="text-xs text-gray-600">逐章填寫標題，可隨時新增或刪除。</p>
                <div className="space-y-2">
                  {chapters.map((ch, idx) => (
                    <div key={ch.id} className="flex gap-2 items-center">
                      <span className="font-mono text-sm w-6 shrink-0 text-gray-500">{idx + 1}.</span>
                      <input
                        type="text"
                        className="flex-1 border-2 border-black p-2 outline-none focus:bg-gray-50"
                        placeholder={`第 ${idx + 1} 章標題`}
                        value={ch.title}
                        onChange={(e) => updateChapter(ch.id, e.target.value)}
                      />
                      <button
                        onClick={() => removeChapter(ch.id)}
                        disabled={chapters.length <= 1}
                        className="border-2 border-black px-3 py-2 text-sm font-bold hover:bg-black hover:text-white transition disabled:opacity-30 disabled:cursor-not-allowed"
                        aria-label="刪除章節"
                      >
                        刪除
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  onClick={addChapter}
                  className="w-full border-2 border-dashed border-black p-2 font-bold text-sm hover:bg-gray-100 transition mt-2"
                >
                  + 新增章節
                </button>
              </div>
            </div>

            {/* 底部：檔案 + 風格 + 生成 */}
            <div className="border-t-2 border-black p-4 space-y-3 bg-white shrink-0">
              <div className="space-y-2">
                <label className="font-bold text-sm block">參考檔案（選填）</label>
                {selectedSyllabusFile ? (
                  <div className="flex items-center gap-2 text-sm border-2 border-black bg-gray-100 px-3 py-1">
                    <span className="font-mono truncate">📎 {selectedSyllabusFile.name}</span>
                    <span className="text-gray-500 shrink-0">({Math.round(selectedSyllabusFile.size / 1024)} KB)</span>
                    <button
                      onClick={clearSyllabusFile}
                      className="ml-auto font-bold hover:bg-black hover:text-white px-2"
                      aria-label="取消選取"
                    >
                      ✕
                    </button>
                  </div>
                ) : (
                  <label className="w-full border-2 border-dashed border-black p-2 font-bold text-sm hover:bg-gray-100 transition cursor-pointer flex justify-center items-center">
                    <input
                      ref={syllabusFileInputRef}
                      type="file"
                      accept="image/*,application/pdf"
                      className="hidden"
                      onChange={(e) => setSelectedSyllabusFile(e.target.files?.[0] ?? null)}
                    />
                    📎 附加圖片或 PDF
                  </label>
                )}
              </div>
              <div className="space-y-2">
                <label className="font-bold text-sm block">YouTube 影片（選填）</label>
                <p className="text-xs text-gray-600">貼上影片網址，AI 會抓取字幕作為參考。</p>
                <input
                  type="url"
                  inputMode="url"
                  value={videoUrl}
                  onChange={(e) => setVideoUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=..."
                  className="w-full border-2 border-black p-2 text-sm font-mono outline-none focus:bg-gray-50"
                />
              </div>
              <div className="space-y-2">
                <label className="font-bold text-sm block">授課風格</label>
                <div className="grid grid-cols-4 gap-2">
                  {['條理', '輕鬆', '簡單介紹', '專業講解'].map((style) => (
                    <label
                      key={style}
                      className={`border-2 border-black p-2 cursor-pointer flex justify-center items-center font-bold text-xs transition-colors ${teachingStyle === style ? 'bg-black text-white' : 'bg-white text-black hover:bg-gray-100'}`}
                    >
                      <input
                        type="radio"
                        name="teachingStyle"
                        value={style}
                        checked={teachingStyle === style}
                        onChange={(e) => setTeachingStyle(e.target.value)}
                        className="hidden"
                      />
                      {style}
                    </label>
                  ))}
                </div>
              </div>
              <button
                onClick={handleGenerateCourse}
                disabled={!courseTopic.trim() || chapters.every((c) => !c.title.trim())}
                className="w-full border-2 border-black bg-black text-white p-3 font-bold hover:bg-gray-800 transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                正式生成課程
              </button>
            </div>
          </aside>
        )}

        {/* ================= 我的筆記 ================= */}
        {currentView === 'whiteboards' && (
          selectedWhiteboardId ? (
            <NoteWorkspace whiteboardId={selectedWhiteboardId} />
          ) : (
            <WhiteboardDashboard
              onOpen={(id) => setSelectedWhiteboardId(id)}
            />
          )
        )}

        {/* ================= 階段三：課程與助教 ================= */}
        {currentView === 'courses' && phase === 'course' && courseData && (
          <div className="animate-fade-in grid grid-cols-1 lg:grid-cols-3 gap-6">
            <section className={`${showAssistant ? 'lg:col-span-2' : 'lg:col-span-3'} border-2 border-black p-6 max-h-[calc(100vh-140px)] overflow-y-auto`}>
              <h2 className="text-2xl font-bold mb-4">{courseData.course_title}</h2>
              <article className="max-w-none leading-relaxed space-y-3 [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:border-b-2 [&_h1]:border-black [&_h1]:pb-2 [&_h1]:mt-6 [&_h2]:text-xl [&_h2]:font-bold [&_h2]:border-b [&_h2]:border-black [&_h2]:pb-1 [&_h2]:mt-5 [&_h3]:text-lg [&_h3]:font-bold [&_h3]:mt-4 [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-6 [&_ul]:my-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_ol]:my-2 [&_li]:my-1 [&_strong]:font-bold [&_code]:bg-gray-100 [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-sm [&_pre]:bg-gray-100 [&_pre]:p-3 [&_pre]:overflow-x-auto [&_pre]:border [&_pre]:border-black">
                <ReactMarkdown
                  components={MARKDOWN_COMPONENTS}
                >
                  {markdownContent}
                </ReactMarkdown>
              </article>
              <div className="mt-6 pt-4 border-t-2 border-black flex flex-wrap gap-3">
                <a
                  href={`data:text/markdown;charset=utf-8,${encodeURIComponent(markdownContent)}`}
                  download={`${courseData.course_title || 'course'}.md`}
                  className="inline-block border-2 border-black bg-white px-4 py-2 font-bold hover:bg-black hover:text-white transition"
                >
                  下載 Markdown 講義
                </a>
                <button
                  onClick={handleGenerateTextNote}
                  className="inline-block border-2 border-black bg-black text-white px-4 py-2 font-bold hover:bg-gray-800 transition"
                >
                  ✨ 一鍵生成 AI 重點筆記
                </button>
              </div>
            </section>

            {showAssistant && (
              <aside className="border-2 border-black flex flex-col max-h-[calc(100vh-140px)]">
                <div className="border-b-2 border-black p-3 font-bold bg-black text-white uppercase tracking-wider text-sm">
                  隨堂 AI 助教
                </div>
                <div className="flex-1 overflow-y-auto p-3 space-y-3">
                  {taMessages.map((msg, i) => (
                    <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                      <div className={`max-w-[90%] border border-black p-2 text-sm whitespace-pre-wrap leading-relaxed ${msg.role === 'user' ? 'bg-black text-white' : 'bg-white text-black'}`}>
                        {msg.content}
                      </div>
                    </div>
                  ))}
                  <div ref={taChatEndRef} />
                </div>
                <div className="border-t-2 border-black p-3 flex gap-2">
                  <input
                    type="text"
                    className="flex-1 border-2 border-black p-2 text-sm outline-none focus:bg-gray-50"
                    placeholder="向助教提問..."
                    value={taInput}
                    onChange={(e) => setTaInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleTaMessage()}
                  />
                  <button
                    onClick={handleTaMessage}
                    className="border-2 border-black bg-white px-4 text-sm font-bold hover:bg-black hover:text-white transition"
                  >
                    問
                  </button>
                </div>
              </aside>
            )}
          </div>
        )}

      </main>

      {/* 主畫面底部 footer：永遠貼底（fixed），審核員與使用者隨時看得到客服資訊。
          z-40 確保它被 header (z-50)、sidebar backdrop (z-55)、loading overlay (z-50)、PaywallModal (z-100) 覆蓋。
          <main> 加上 pb-24 / md:pb-20 讓內容能滾過 footer 不被擋住底部。 */}
      <footer className="fixed bottom-0 left-0 right-0 z-40 border-t-2 border-black bg-white px-4 md:px-8 py-2 md:py-3">
        <div className="max-w-6xl mx-auto flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 sm:gap-3 text-xs text-gray-600">
          <div className="text-center sm:text-left leading-tight">
            <span className="whitespace-nowrap">
              客服信箱：
              <a
                href="mailto:d94309793@gmail.com"
                className="underline font-bold hover:bg-black hover:text-white"
              >
                d94309793@gmail.com
              </a>
            </span>
            <span className="hidden md:inline mx-2 text-gray-300">|</span>
            <span className="block md:inline whitespace-nowrap">客服時間：週一至週五 09:00-18:00</span>
          </div>
          <nav aria-label="footer" className="flex items-center justify-center gap-3 whitespace-nowrap">
            <Link href="/privacy" className="hover:underline hover:text-black">
              隱私權政策
            </Link>
            <span aria-hidden="true" className="text-gray-300">|</span>
            <Link href="/terms" className="hover:underline hover:text-black">
              服務條款
            </Link>
          </nav>
        </div>
      </footer>

      <PaywallModal
        open={isPaywallOpen}
        onClose={() => setIsPaywallOpen(false)}
        onUpgrade={() => { setIsPaywallOpen(false); handleUpgrade(); }}
        courseCount={userPlan?.course_count}
        freeLimit={userPlan?.free_limit}
      />

    </div>
  );
}