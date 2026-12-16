import React, { useState, useRef, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/context/AuthContext';
import { visitService } from '@/services/visitService';
import {
  locationAuditService,
  ClientLocationAuditRecord,
} from '@/services/locationAuditService';
import { formatUserFriendlyError } from '@/utils/errorMessages';
import {
  X,
  MapPin,
  Camera,
  RotateCcw,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Send,
} from 'lucide-react';

interface LocationAuditProofModalProps {
  audit: ClientLocationAuditRecord | null;
  isOpen: boolean;
  onClose: () => void;
  onSubmitted: () => Promise<void> | void;
}

export const LocationAuditProofModal: React.FC<LocationAuditProofModalProps> = ({
  audit,
  isOpen,
  onClose,
  onSubmitted,
}) => {
  const { currentUser } = useAuth();
  const [responseText, setResponseText] = useState('');
  const [gpsFix, setGpsFix] = useState<{
    latitude: number;
    longitude: number;
    accuracy: number;
  } | null>(null);
  const [isAcquiringGps, setIsAcquiringGps] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [mediaStream, setMediaStream] = useState<MediaStream | null>(null);
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);

  const stopCamera = () => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setMediaStream(null);
    setIsCameraActive(false);
  };

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      return;
    }
    setResponseText('');
    setGpsFix(null);
    setGpsError(null);
    setCameraError(null);
    setSubmitError(null);
    setPhotoFile(null);
    setPhotoPreviewUrl(null);
  }, [isOpen, audit?.id]);

  useEffect(() => {
    if (videoRef.current && mediaStream && isCameraActive) {
      videoRef.current.srcObject = mediaStream;
      videoRef.current.play().catch(() => {});
    }
  }, [mediaStream, isCameraActive]);

  useEffect(() => {
    return () => {
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
      }
      if (photoPreviewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(photoPreviewUrl);
      }
    };
  }, [photoPreviewUrl]);

  if (!isOpen || !audit) return null;

  const handleAcquireGps = async () => {
    setGpsError(null);
    setIsAcquiringGps(true);
    try {
      const fix = await visitService.getCurrentLocation();
      setGpsFix({
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: fix.accuracy,
      });
    } catch (err: any) {
      setGpsError(
        formatUserFriendlyError(err, 'gps', 'Unable to capture live GPS location. Move outdoors and retry.')
      );
    } finally {
      setIsAcquiringGps(false);
    }
  };

  const startCamera = async (mode: 'environment' | 'user' = facingMode) => {
    setCameraError(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCameraError('Live camera capture is not available in this browser.');
      return;
    }

    stopCamera();
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: mode }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
      mediaStreamRef.current = stream;
      setMediaStream(stream);
      setIsCameraActive(true);
    } catch (err: any) {
      setCameraError(
        formatUserFriendlyError(err, 'camera', 'Unable to access your device camera. Check permissions and retry.')
      );
      setIsCameraActive(false);
    }
  };

  const switchCamera = async () => {
    const next = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(next);
    await startCamera(next);
  };

  const handleCapturePhoto = () => {
    const video = videoRef.current;
    if (!video || !mediaStreamRef.current) {
      setCameraError('Camera preview is not ready. Tap Start Camera.');
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (facingMode === 'user') {
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const captured = new File([blob], `location-proof-${Date.now()}.jpg`, {
          type: 'image/jpeg',
        });
        if (photoPreviewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(photoPreviewUrl);
        }
        setPhotoFile(captured);
        setPhotoPreviewUrl(
          typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(captured)
            : 'data:image/jpeg;base64,'
        );
        stopCamera();
      },
      'image/jpeg',
      0.86
    );
  };

  const handleSubmit = async () => {
    setSubmitError(null);
    if (!gpsFix) {
      setSubmitError('Please capture your live device GPS position at the client premises.');
      return;
    }
    if (!photoFile) {
      setSubmitError('Please capture a live premises photograph showing the physical location.');
      return;
    }
    if (!responseText.trim()) {
      setSubmitError('Please provide an explanation and nearby landmark details.');
      return;
    }

    setIsSubmitting(true);
    try {
      const { success, error } = await locationAuditService.submitSalespersonLocationProof({
        auditId: audit.id,
        userId: currentUser.id,
        responseText: responseText.trim(),
        photoBlob: photoFile,
        proofLat: gpsFix.latitude,
        proofLng: gpsFix.longitude,
        proofAccuracyM: gpsFix.accuracy,
      });

      if (!success || error) {
        throw error || new Error('Could not submit proof right now.');
      }

      await onSubmitted();
      onClose();
    } catch (err: any) {
      setSubmitError(
        formatUserFriendlyError(err, 'review', 'Unable to submit your location proof right now. Please retry.')
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 select-none">
      <div className="bg-white w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 max-h-[94vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="p-4 border-b border-slate-100 bg-blue-50/70 flex items-center justify-between shrink-0">
          <div>
            <span className="text-[10px] font-bold uppercase tracking-wider text-brand-blue">
              Location Audit Query Response
            </span>
            <h3 className="text-sm font-bold text-slate-900">
              {audit.organisationName} — {audit.branchName}
            </h3>
            <p className="text-[11px] text-slate-600">{audit.submittedAddress}</p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
            aria-label="Close proof modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto text-xs">
          {/* Manager Query Context */}
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-1">
            <span className="text-[10px] font-bold uppercase tracking-wider text-amber-900">
              Country Sales Head Query:
            </span>
            <p className="text-slate-900 font-medium leading-relaxed">
              &ldquo;{audit.salesHeadQuery}&rdquo;
            </p>
            {audit.branchOperatingStatus === 'inactive' && (
              <p className="text-[11px] text-rose-800 font-semibold pt-1">
                Note: This site is currently decommissioned pending your on-site verification proof.
              </p>
            )}
          </div>

          {/* Step 1: Fresh Live GPS */}
          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-slate-900 flex items-center gap-1.5">
                <MapPin className="w-4 h-4 text-brand-blue" />
                1. Capture Fresh Live GPS *
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleAcquireGps}
                disabled={isAcquiringGps}
                className="h-8 text-xs font-bold bg-white border-slate-300 gap-1"
              >
                {isAcquiringGps ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                {gpsFix ? 'Re-Acquire GPS' : 'Acquire Live GPS'}
              </Button>
            </div>
            {gpsFix ? (
              <div className="text-[11px] font-mono font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>
                  {gpsFix.latitude.toFixed(5)}, {gpsFix.longitude.toFixed(5)} (±{Math.round(gpsFix.accuracy)}m)
                </span>
              </div>
            ) : (
              <p className="text-[11px] text-slate-500">
                Stand at the client entrance and tap Acquire Live GPS.
              </p>
            )}
            {gpsError && (
              <p className="text-[11px] text-rose-700 font-semibold">{gpsError}</p>
            )}
          </div>

          {/* Step 2: Live Camera Capture */}
          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-slate-900 flex items-center gap-1.5">
                <Camera className="w-4 h-4 text-brand-blue" />
                2. Capture Live Premises Photo *
              </span>
              {!isCameraActive && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => startCamera(facingMode)}
                  className="h-8 text-xs font-bold bg-white border-slate-300 gap-1"
                >
                  <Camera className="w-3.5 h-3.5" />
                  {photoPreviewUrl ? 'Retake Photo' : 'Start Camera'}
                </Button>
              )}
            </div>

            {isCameraActive && (
              <div className="space-y-2">
                <div className="relative rounded-xl overflow-hidden bg-slate-900 aspect-video">
                  <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={switchCamera}
                    className="h-9 text-xs font-semibold gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> Flip Camera
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleCapturePhoto}
                    className="flex-1 h-9 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 text-white"
                  >
                    Snap Live Photo
                  </Button>
                </div>
              </div>
            )}

            {photoPreviewUrl && !isCameraActive && (
              <div className="space-y-1.5">
                <img
                  src={photoPreviewUrl}
                  alt="Captured proof"
                  className="w-full max-h-48 object-cover rounded-lg border border-slate-300"
                />
                <span className="text-[11px] font-semibold text-emerald-700 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" /> Live premises proof photo attached
                </span>
              </div>
            )}

            {cameraError && (
              <p className="text-[11px] text-rose-700 font-semibold">{cameraError}</p>
            )}
          </div>

          {/* Step 3: Explanation */}
          <div className="space-y-1">
            <label className="font-bold text-slate-900 block">
              3. Location Verification Explanation *
            </label>
            <textarea
              rows={3}
              value={responseText}
              onChange={(e) => setResponseText(e.target.value)}
              placeholder="Explain exact premises signage, street landmarks, or why the previous pin differed..."
              className="w-full p-2.5 rounded-lg border border-slate-300 text-xs bg-white focus:outline-hidden focus:ring-2 focus:ring-brand-blue"
            />
          </div>

          {submitError && (
            <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-[11px] font-semibold flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{submitError}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-slate-100 bg-slate-50 flex items-center justify-end gap-2 shrink-0">
          <Button variant="outline" size="sm" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSubmit}
            disabled={isSubmitting}
            className="bg-brand-blue hover:bg-blue-700 text-white font-bold gap-1.5 h-9 px-4"
          >
            {isSubmitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            Submit Proof to Sales Head
          </Button>
        </div>
      </div>
    </div>
  );
};
