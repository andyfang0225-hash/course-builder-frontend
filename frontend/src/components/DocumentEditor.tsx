'use client';

import { useEffect, useRef, useState } from 'react';
import { useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import '@blocknote/mantine/style.css';
import type { PartialBlock } from '@blocknote/core';
import { API_BASE_URL, getAuthHeaders } from '@/lib/api';

interface Props {
  whiteboardId: string;
}

function parseContent(raw: string): PartialBlock[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed as PartialBlock[];
  } catch {}
  return [{ type: 'paragraph', content: raw }];
}

export default function DocumentEditor({ whiteboardId }: Props) {
  const [loaded, setLoaded] = useState(false);
  const [initialContent, setInitialContent] = useState<PartialBlock[] | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const headers = await getAuthHeaders();
        if (!headers) { if (!cancelled) setLoaded(true); return; }
        const res = await fetch(`${API_BASE_URL}/api/whiteboards/${whiteboardId}/bundle`, {
          headers,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (cancelled) return;
        setInitialContent(parseContent(data.whiteboard?.document_content ?? ''));
      } catch (err) {
        console.error('讀取文件失敗', err);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [whiteboardId]);

  if (!loaded) {
    return <div className="p-8 text-center text-gray-500">載入中...</div>;
  }

  return (
    <DocumentEditorInner
      key={whiteboardId}
      whiteboardId={whiteboardId}
      initialContent={initialContent}
    />
  );
}

function DocumentEditorInner({
  whiteboardId,
  initialContent,
}: {
  whiteboardId: string;
  initialContent: PartialBlock[] | undefined;
}) {
  const editor = useCreateBlockNote({ initialContent });
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');

  const contentSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (contentSaveTimer.current) clearTimeout(contentSaveTimer.current);
  }, []);

  const handleContentChange = () => {
    if (contentSaveTimer.current) clearTimeout(contentSaveTimer.current);
    setSaveStatus('saving');
    contentSaveTimer.current = setTimeout(async () => {
      try {
        const headers = await getAuthHeaders();
        if (!headers) { setSaveStatus('idle'); return; }
        const content = JSON.stringify(editor.document);
        const res = await fetch(`${API_BASE_URL}/api/whiteboards/${whiteboardId}/document`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ content }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setSaveStatus('saved');
      } catch (err) {
        console.error('儲存文件失敗', err);
        setSaveStatus('idle');
      }
    }, 700);
  };

  return (
    <div className="max-w-4xl mx-auto">
      <div className="flex justify-end text-xs text-gray-500 font-mono mb-1 h-4">
        {saveStatus === 'saving' ? '儲存中...' : saveStatus === 'saved' ? '已儲存' : ''}
      </div>
      <div className="bg-white min-h-[calc(100vh-220px)]">
        <BlockNoteView
          editor={editor}
          theme="light"
          onChange={handleContentChange}
        />
      </div>
    </div>
  );
}
