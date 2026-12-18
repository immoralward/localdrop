import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy } from 'lucide-react';
import { formatManualCode } from '../utils/format.js';

interface QrCodeCardProps {
  joinUrl: string;
  manualCode: string;
}

export function QrCodeCard({ joinUrl, manualCode }: QrCodeCardProps) {
  const [dataUrl, setDataUrl] = useState<string>('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    let active = true;
    void QRCode.toDataURL(joinUrl, {
      width: 240,
      margin: 2,
      color: {
        dark: '#09090b',
        light: '#ffffff',
      },
      errorCorrectionLevel: 'M',
    }).then((url) => {
      if (active) setDataUrl(url);
    });
    return () => {
      active = false;
    };
  }, [joinUrl]);

  const copyText = async (text: string, kind: 'url' | 'code') => {
    try {
      await navigator.clipboard.writeText(text);
      if (kind === 'url') {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 1800);
      } else {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
      }
    } catch {
      // Clipboard may be restricted on insecure origins.
    }
  };

  return (
    <div className="flex flex-col items-center gap-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
      <div className="rounded-xl bg-white p-3 shadow-sm">
        {dataUrl ? (
          <img
            src={dataUrl}
            alt="QR code to join LocalDrop session"
            className="h-48 w-48 sm:h-52 sm:w-52"
          />
        ) : (
          <div className="flex h-48 w-48 items-center justify-center text-xs text-zinc-500">
            Generating QR...
          </div>
        )}
      </div>

      <div className="w-full space-y-3 text-center">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-zinc-400">
            Manual Joining Code
          </p>
          <div className="mt-1.5 flex items-center justify-center gap-2">
            <span
              data-testid="manual-code"
              className="rounded-lg border border-zinc-700 bg-zinc-950 px-4 py-1.5 font-mono text-xl font-semibold tracking-widest text-emerald-400"
            >
              {formatManualCode(manualCode)}
            </span>
            <button
              type="button"
              onClick={() => void copyText(manualCode, 'code')}
              className="rounded-lg border border-zinc-700 bg-zinc-800/80 p-2 text-zinc-300 transition hover:bg-zinc-700 hover:text-white"
              title="Copy manual code"
            >
              {copiedCode ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-left">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-zinc-400">
            {joinUrl}
          </span>
          <button
            type="button"
            onClick={() => void copyText(joinUrl, 'url')}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-zinc-700"
          >
            {copiedUrl ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                Copy Link
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
