import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import SignaturePad from 'signature_pad';
import {
  AlertCircle,
  CheckCircle2,
  Eraser,
  FileText,
  PenTool,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { PdfCanvasViewer } from '../components/PdfCanvasViewer';
import { buildApiUrl } from '../lib/api';

type Lang = 'en' | 'si' | 'ta';

const COPY: Record<
  Lang,
  {
    brand: string;
    subtitle: string;
    rolePrincipal: string;
    roleSpouse: string;
    instruction: string;
    viewDocBtn: string;
    docModalTitle: string;
    consentLabel: string;
    canvasLabel: string;
    canvasHint: string;
    clearBtn: string;
    doneBtn: string;
    confirmTitle: string;
    confirmBody: string;
    confirmAction: string;
    successTitle: string;
    successMessage: string;
    testBanner: string;
  }
> = {
  en: {
    brand: 'Janashakthi Life',
    subtitle: 'Digital Signature Card Collection',
    rolePrincipal: 'Principal Life Assured',
    roleSpouse: 'Insured Spouse',
    instruction:
      'Please review the official declaration document, confirm consent, and sign clearly inside the box below.',
    viewDocBtn: 'View Official Declaration Document',
    docModalTitle: 'Official Insurance Declaration & Signature Card',
    consentLabel:
      'I confirm that I have reviewed the official declaration document and voluntarily provide my handwritten signature for this insurance signature card.',
    canvasLabel: 'Handwritten Signature',
    canvasHint: 'Sign using your finger, stylus, or mouse',
    clearBtn: 'Clear Signature',
    doneBtn: 'Done',
    confirmTitle: 'Confirm Signature Submission',
    confirmBody:
      'Once submitted, your handwritten signature is permanently recorded and cannot be edited or resubmitted using this link.',
    confirmAction: 'Submit Signature',
    successTitle: 'Signature Recorded',
    successMessage: 'Thank you. Your signature has been submitted successfully.',
    testBanner: 'Pre-Production Synthetic Test Mode — For Verification Only',
  },
  si: {
    brand: 'ජනශක්ති ලයිෆ්',
    subtitle: 'ඩිජිටල් අත්සන් කාඩ්පත',
    rolePrincipal: 'ප්‍රධාන ජීවිත රක්ෂිතයා',
    roleSpouse: 'කලත්‍රයා (රක්ෂිත කලත්‍රයා)',
    instruction:
      'කරුණාකර නිල ප්‍රකාශන ලේඛනය පරීක්ෂා කර, එකඟතාව තහවුරු කර පහත කොටුව තුළ පැහැදිලිව අත්සන් කරන්න.',
    viewDocBtn: 'නිල ප්‍රකාශන ලේඛනය බලන්න',
    docModalTitle: 'නිල රක්ෂණ ප්‍රකාශනය සහ අත්සන් කාඩ්පත',
    consentLabel:
      'මම නිල ප්‍රකාශන ලේඛනය පරීක්ෂා කළ බවත්, මෙම රක්ෂණ අත්සන් කාඩ්පත සඳහා මගේ අත්සන ස්වේච්ඡාවෙන් ලබා දෙන බවත් තහවුරු කරමි.',
    canvasLabel: 'අත්සන',
    canvasHint: 'ඇඟිල්ලෙන්, ස්ටයිලස් පෑනෙන් හෝ මවුසයෙන් අත්සන් කරන්න',
    clearBtn: 'මකන්න',
    doneBtn: 'අවසන් කරන්න',
    confirmTitle: 'අත්සන තහවුරු කරන්න',
    confirmBody:
      'ඉදිරිපත් කළ පසු ඔබගේ අත්සන ස්ථිරව සටහන් වන අතර මෙම සබැඳිය හරහා නැවත වෙනස් කළ නොහැක.',
    confirmAction: 'අත්සන යවන්න',
    successTitle: 'අත්සන සාර්ථකව සටහන් විය',
    successMessage: 'Thank you. Your signature has been submitted successfully.',
    testBanner: 'පූර්ව-නිෂ්පාදන පරීක්ෂණ මාදිලිය',
  },
  ta: {
    brand: 'ஜனசக்தி லைஃப்',
    subtitle: 'டிஜிட்டல் கையொப்ப அட்டை',
    rolePrincipal: 'பிரதான ஆயுள் காப்புறுதியாளர்',
    roleSpouse: 'காப்புறுதி செய்யப்பட்ட துணைவர்',
    instruction:
      'அதிகாரப்பூர்வ அறிவிப்பு ஆவணத்தை பார்வையிட்டு, சம்மதத்தை உறுதிப்படுத்தி கீழே உள்ள பெட்டியில் தெளிவாக கையொப்பமிடவும்.',
    viewDocBtn: 'அதிகாரப்பூர்வ அறிவிப்பு ஆவணத்தைக் காண்க',
    docModalTitle: 'அதிகாரப்பூர்வ காப்புறுதி அறிவிப்பு மற்றும் கையொப்ப அட்டை',
    consentLabel:
      'அதிகாரப்பூர்வ அறிவிப்பு ஆவணத்தை நான் பார்வையிட்டேன் என்பதையும், இந்த காப்புறுதி கையொப்ப அட்டைக்காக எனது கையொப்பத்தை விருப்பத்துடன் வழங்குகிறேன் என்பதையும் உறுதிப்படுத்துகிறேன்.',
    canvasLabel: 'கையொப்பம்',
    canvasHint: 'விரல், ஸ்டைலஸ் அல்லது மவுஸ் மூலம் கையொப்பமிடுங்கள்',
    clearBtn: 'அழிக்கவும்',
    doneBtn: 'முடிந்தது',
    confirmTitle: 'கையொப்பத்தை உறுதிப்படுத்தவும்',
    confirmBody:
      'சமர்ப்பிக்கப்பட்டவுடன் உங்கள் கையொப்பம் நிரந்தரமாக பதிவு செய்யப்படும். இந்த இணைப்பை மீண்டும் பயன்படுத்த முடியாது.',
    confirmAction: 'கையொப்பத்தை சமர்ப்பிக்கவும்',
    successTitle: 'கையொப்பம் பதிவு செய்யப்பட்டது',
    successMessage: 'Thank you. Your signature has been submitted successfully.',
    testBanner: 'முன்-உற்பத்தி சோதனை முறை',
  },
};

interface SignMeta {
  requestId: string;
  role: 'principal' | 'spouse';
  isTestRequest: boolean;
  templateName: string;
  templateVersion: number;
  expiresAt: string;
}

export function CustomerSignPage() {
  const { token } = useParams<{ token: string }>();
  const [lang, setLang] = useState<Lang>('en');
  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<SignMeta | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [showDocModal, setShowDocModal] = useState(false);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [hasStroke, setHasStroke] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedMessage, setSubmittedMessage] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const padRef = useRef<SignaturePad | null>(null);

  const t = COPY[lang];

  useEffect(() => {
    if (!token) {
      setLoadError('Invalid signing link.');
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetch(buildApiUrl(`/api/sign/${encodeURIComponent(token)}`))
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Signing link unavailable.');
        }
        return data as SignMeta;
      })
      .then((data) => {
        if (!cancelled) {
          setMeta(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Unable to load signing link.');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const resizeCanvasPreservingStrokes = useCallback(() => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    const pad = padRef.current;
    if (!canvas || !wrapper || !pad) return;

    const existingData = pad.isEmpty() ? null : pad.toData();
    const ratio = Math.max(window.devicePixelRatio || 1, 1);
    const width = wrapper.clientWidth;
    const height = wrapper.clientHeight;
    if (width <= 0 || height <= 0) return;

    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    pad.clear();
    if (existingData && existingData.length > 0) {
      pad.fromData(existingData);
      setHasStroke(true);
    } else {
      setHasStroke(false);
    }
  }, []);

  useEffect(() => {
    if (!meta || submittedMessage) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const pad = new SignaturePad(canvas, {
      minWidth: 1.4,
      maxWidth: 3.0,
      penColor: '#111827',
      backgroundColor: 'rgba(0,0,0,0)',
    });
    padRef.current = pad;

    const handleEndStroke = () => {
      setHasStroke(!pad.isEmpty());
    };
    pad.addEventListener('endStroke', handleEndStroke);

    resizeCanvasPreservingStrokes();
    const ro = new ResizeObserver(() => resizeCanvasPreservingStrokes());
    if (wrapperRef.current) ro.observe(wrapperRef.current);
    window.addEventListener('orientationchange', resizeCanvasPreservingStrokes);

    return () => {
      pad.removeEventListener('endStroke', handleEndStroke);
      pad.off();
      ro.disconnect();
      window.removeEventListener('orientationchange', resizeCanvasPreservingStrokes);
    };
  }, [meta, submittedMessage, resizeCanvasPreservingStrokes]);

  const handleClear = () => {
    padRef.current?.clear();
    setHasStroke(false);
    setSubmitError(null);
  };

  const canSubmit = hasStroke && consentAccepted && !submitting;

  const handleConfirmSubmit = async () => {
    if (!token || !padRef.current || padRef.current.isEmpty()) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const dataUrl = padRef.current.toDataURL('image/png');
      const res = await fetch(buildApiUrl(`/api/sign/${encodeURIComponent(token)}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signatureDataUrl: dataUrl,
          consentAccepted: true,
          language: lang,
        }),
      });
      const payload = await res.json();
      if (!res.ok) {
        throw new Error(payload.error || 'Submission failed.');
      }
      setConfirmOpen(false);
      setSubmittedMessage(payload.message || 'Thank you. Your signature has been submitted successfully.');
    } catch (err) {
      setConfirmOpen(false);
      setSubmitError(err instanceof Error ? err.message : 'Unable to submit signature.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-6 text-sm text-neutral-600">
        Verifying secure signing link...
      </div>
    );
  }

  if (loadError || !meta) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white border border-neutral-200 rounded-xl p-6 space-y-4 text-center">
          <AlertCircle className="w-10 h-10 text-[#A61C3C] mx-auto" />
          <h1 className="text-lg font-bold text-neutral-900">Signing Link Unavailable</h1>
          <p className="text-sm text-neutral-600">{loadError || 'This link is invalid or expired.'}</p>
        </div>
      </div>
    );
  }

  if (submittedMessage) {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white border border-neutral-200 rounded-xl p-8 space-y-4 text-center">
          <CheckCircle2 className="w-12 h-12 text-emerald-700 mx-auto" />
          <h1 className="text-xl font-bold text-neutral-900">{t.successTitle}</h1>
          <p className="text-sm text-neutral-700 leading-relaxed">{submittedMessage}</p>
          <p className="text-xs text-neutral-500 font-mono tabular-nums pt-2">
            {meta.requestId} · v{meta.templateVersion}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col">
      {/* Compact Sticky Top Brand Header (<= 15% mobile viewport) */}
      <header className="sticky top-0 z-30 h-14 bg-white border-b border-neutral-200 px-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-[#7A1228] flex items-center justify-center text-white shrink-0">
            <PenTool className="w-4 h-4" />
          </div>
          <span className="font-bold text-sm text-neutral-900 truncate">{t.brand}</span>
        </div>

        {/* Language Segmented Switch */}
        <div className="flex items-center gap-1 bg-neutral-100 p-1 rounded-lg shrink-0">
          {(['en', 'si', 'ta'] as Lang[]).map((code) => (
            <button
              key={code}
              type="button"
              onClick={() => setLang(code)}
              className={`min-h-[32px] px-2.5 text-xs font-medium rounded-md transition-colors ${
                lang === code ? 'bg-white text-[#7A1228] shadow-sm' : 'text-neutral-600 hover:text-neutral-900'
              }`}
            >
              {code === 'en' ? 'EN' : code === 'si' ? 'සිං' : 'தமி'}
            </button>
          ))}
        </div>
      </header>

      {meta.isTestRequest && (
        <div className="bg-amber-50 border-b border-amber-200 px-4 py-2 text-center text-xs font-medium text-amber-900">
          {t.testBanner}
        </div>
      )}

      <main className="flex-1 max-w-xl w-full mx-auto px-4 py-6 space-y-5">
        <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-[#7A1228]">
              {meta.role === 'principal' ? t.rolePrincipal : t.roleSpouse}
            </p>
            <h1 className="text-lg font-bold text-neutral-900">{t.subtitle}</h1>
            <p className="text-sm text-neutral-600 leading-relaxed">{t.instruction}</p>
          </div>

          <button
            type="button"
            onClick={() => setShowDocModal(true)}
            className="w-full min-h-[44px] flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-[#7A1228] bg-[#7A1228]/5 hover:bg-[#7A1228]/10 border border-[#7A1228]/20 rounded-lg transition-colors"
          >
            <FileText className="w-4 h-4 shrink-0" />
            <span>{t.viewDocBtn}</span>
          </button>
        </div>

        {/* Signature Pad Canvas */}
        <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-neutral-900">{t.canvasLabel}</h2>
              <p className="text-xs text-neutral-500">{t.canvasHint}</p>
            </div>
            <button
              type="button"
              onClick={handleClear}
              className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-neutral-700 bg-white border border-neutral-300 hover:bg-neutral-50 rounded-lg transition-colors shrink-0"
            >
              <Eraser className="w-3.5 h-3.5" />
              <span>{t.clearBtn}</span>
            </button>
          </div>

          <div
            ref={wrapperRef}
            className="relative w-full h-56 sm:h-64 bg-[#FAFAFA] border-2 border-dashed border-neutral-300 rounded-xl overflow-hidden select-none"
            style={{ touchAction: 'none' }}
          >
            <canvas
              ref={canvasRef}
              className="block w-full h-full cursor-crosshair"
              style={{ touchAction: 'none' }}
            />
            {!hasStroke && (
              <div className="pointer-events-none absolute inset-x-6 bottom-8 border-b border-neutral-300" />
            )}
          </div>
        </div>

        {/* Consent Acknowledgment */}
        <div className="bg-white border border-neutral-200 rounded-xl p-5 space-y-4">
          <label className="flex items-start gap-3 cursor-pointer min-h-[44px]">
            <input
              type="checkbox"
              checked={consentAccepted}
              onChange={(e) => setConsentAccepted(e.target.checked)}
              className="mt-1 w-5 h-5 accent-[#7A1228] rounded shrink-0"
            />
            <span className="text-sm text-neutral-700 leading-relaxed">{t.consentLabel}</span>
          </label>

          {submitError && (
            <div className="flex items-start gap-2 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-[#A61C3C]">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{submitError}</span>
            </div>
          )}

          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => setConfirmOpen(true)}
            className="w-full min-h-[48px] py-3 px-6 text-base font-semibold text-white bg-[#7A1228] hover:bg-[#610D1F] rounded-xl transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            {t.doneBtn}
          </button>
        </div>
      </main>

      {/* Official Document Modal */}
      {showDocModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/60">
          <div className="max-w-3xl w-full max-h-[92vh] bg-white rounded-xl overflow-hidden flex flex-col border border-neutral-200">
            <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-200">
              <h3 className="text-sm font-semibold text-neutral-900 truncate">{t.docModalTitle}</h3>
              <button
                type="button"
                onClick={() => setShowDocModal(false)}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center text-neutral-500 hover:text-neutral-900"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto bg-neutral-100 p-3 sm:p-5">
              <div className="max-w-2xl mx-auto border border-neutral-300 bg-white">
                <PdfCanvasViewer
                  sourceUrl={buildApiUrl(`/api/sign/${encodeURIComponent(token || '')}/document`)}
                  scale={1.5}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title={t.confirmTitle}
        description={t.confirmBody}
        confirmLabel={t.confirmAction}
        loading={submitting}
        onConfirm={handleConfirmSubmit}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}
