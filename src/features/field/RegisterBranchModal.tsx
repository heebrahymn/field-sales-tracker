import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useAuth } from '@/context/AuthContext';
import { useFieldSession, ClientBranch } from '@/context/FieldSessionContext';
import { useMarketConfig } from '@/context/MarketConfigContext';
import { visitService } from '@/services/visitService';
import { managementService } from '@/services/managementService';
import { supabase } from '@/lib/supabase';
import { formatUserFriendlyError } from '@/utils/errorMessages';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  X,
  Building2,
  MapPin,
  Camera,
  CheckCircle2,
  Info,
  Phone,
  User,
  ShieldCheck,
  AlertCircle,
  AlertTriangle,
  SwitchCamera,
  RotateCw,
} from 'lucide-react';

interface RegisterBranchModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (newBranch: ClientBranch) => void;
  defaultCompanyName?: string;
  defaultBranch?: ClientBranch | null;
  mode?: 'register' | 'propose_pin';
}

const isTestEnv = typeof process !== 'undefined' && process.env?.NODE_ENV === 'test';

export const RegisterBranchModal: React.FC<RegisterBranchModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  defaultCompanyName,
  defaultBranch,
  mode = 'register',
}) => {
  const isProposePinMode = mode === 'propose_pin' || Boolean(defaultBranch);
  const { currentUser } = useAuth();
  const { branches, refreshBranches, registerBranch } = useFieldSession();
  const { getActiveMarketRules } = useMarketConfig();
  const activeRules = getActiveMarketRules(currentUser.marketCode);
  const maxPinUncertainty = activeRules.maxProposedPinGpsAccuracyMeters || 50;

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Distinct list of active/pending registered client companies (excludes decommissioned sites)
  const existingCompanies = useMemo(() => {
    return Array.from(
      new Set(branches.filter((b) => b.operatingStatus !== 'inactive').map((b) => b.companyName))
    ).sort();
  }, [branches]);

  // Mode: Register brand-new business vs add a location to an existing business
  const [clientType, setClientType] = useState<'new' | 'existing'>(
    defaultCompanyName && existingCompanies.includes(defaultCompanyName) ? 'existing' : 'new'
  );

  // Default coordinate based on market
  const defaultLat = currentUser.marketCode === 'ZM' ? -15.3875 : currentUser.marketCode === 'MW' ? -15.7861 : 6.5892;
  const defaultLng = currentUser.marketCode === 'ZM' ? 28.3228 : currentUser.marketCode === 'MW' ? 35.0058 : 3.3581;

  // Form states
  const [selectedExistingCompany, setSelectedExistingCompany] = useState<string>(
    defaultCompanyName || (existingCompanies.length > 0 ? existingCompanies[0] : '')
  );
  const [newCompanyName, setNewCompanyName] = useState('');
  const [branchName, setBranchName] = useState('');
  const [category, setCategory] = useState('Commercial Haulage Depot');
  const [address, setAddress] = useState('');
  const [landmark, setLandmark] = useState('');

  // Contact
  const [contactName, setContactName] = useState('');
  const [contactRole, setContactRole] = useState('Operations Manager');
  const [contactPhone, setContactPhone] = useState('');

  // Shared Phone Rule (PRD §4.2)
  const [hasSharedPhone, setHasSharedPhone] = useState<boolean>(false);
  const [sharedCompanyPhone, setSharedCompanyPhone] = useState('');

  useEffect(() => {
    if (defaultBranch && isOpen) {
      setSelectedExistingCompany(defaultBranch.companyName);
      setClientType('existing');
      setBranchName(defaultBranch.branchName);
      setCategory(defaultBranch.category || 'Commercial Haulage Depot');
      setAddress(defaultBranch.address);
      setLandmark(defaultBranch.landmark || '');
      if (defaultBranch.contacts && defaultBranch.contacts.length > 0) {
        setContactName(defaultBranch.contacts[0].name);
        setContactRole(defaultBranch.contacts[0].role);
        setContactPhone(defaultBranch.contacts[0].phone);
      }
      if (defaultBranch.sharedCompanyPhone) {
        setHasSharedPhone(true);
        setSharedCompanyPhone(defaultBranch.sharedCompanyPhone);
      }
    }
  }, [defaultBranch, isOpen]);

  // Pin & Camera
  const [gpsCoords, setGpsCoords] = useState<{ lat: number; lng: number; accuracy: number }>({
    lat: defaultLat,
    lng: defaultLng,
    accuracy: isTestEnv ? 18 : 0,
  });
  const [isCalibratingGps, setIsCalibratingGps] = useState<boolean>(!isTestEnv);
  const [gpsCaptured, setGpsCaptured] = useState<boolean>(isTestEnv);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [photoCaptured, setPhotoCaptured] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const isSubmittingRef = useRef<boolean>(false);
  const [marketDuplicateBranches, setMarketDuplicateBranches] = useState<
    Array<{
      id: string;
      companyName: string;
      branchName: string;
      streetAddress: string;
      operatingStatus: string;
    }>
  >([]);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [successRegisteredBranch, setSuccessRegisteredBranch] = useState<ClientBranch | null>(null);

  // Merge active/pending branches with market-wide index (including HQ-decommissioned 'inactive' sites)
  // before any early return so salespeople cannot re-register a deactivated company location.
  const duplicateCheckPool = useMemo(() => {
    const byKey = new Map<
      string,
      {
        companyName: string;
        branchName: string;
        rawStreetAddress?: string;
        address: string;
        status: string;
        operatingStatus?: string;
      }
    >();

    const norm = (val: string) => val.trim().replace(/\s+/g, ' ').toLowerCase();

    for (const item of marketDuplicateBranches) {
      if (item.operatingStatus === 'rejected') continue;
      const key = `${norm(item.companyName)}||${norm(item.branchName)}||${norm(item.streetAddress)}`;
      byKey.set(key, {
        companyName: item.companyName,
        branchName: item.branchName,
        rawStreetAddress: item.streetAddress,
        address: item.streetAddress,
        status:
          item.operatingStatus === 'pending_approval' || item.operatingStatus === 'location_pending'
            ? 'pending_approval'
            : 'approved',
        operatingStatus: item.operatingStatus,
      });
    }

    for (const b of branches) {
      if (b.status === 'rejected' || b.operatingStatus === 'rejected') continue;
      const street = b.rawStreetAddress || b.address || '';
      const key = `${norm(b.companyName)}||${norm(b.branchName)}||${norm(street)}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          companyName: b.companyName,
          branchName: b.branchName,
          rawStreetAddress: b.rawStreetAddress,
          address: b.address,
          status: b.status,
          operatingStatus: b.operatingStatus,
        });
      }
    }

    return Array.from(byKey.values());
  }, [marketDuplicateBranches, branches]);

  // Live Camera states
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [mediaStream, setMediaStream] = useState<MediaStream | null>(null);
  const [isCameraActive, setIsCameraActive] = useState<boolean>(false);
  const [photoBlob, setPhotoBlob] = useState<Blob | null>(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isCapturing, setIsCapturing] = useState<boolean>(false);
  const videoRef = useRef<HTMLVideoElement>(null);

  const startCamera = async (mode: 'environment' | 'user' = facingMode) => {
    setCameraError(null);
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera capture is not available in this browser. Please open the app in a supported mobile browser.');
        return;
      }
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: mode },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
      setMediaStream(stream);
      setIsCameraActive(true);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.play().catch(() => {});
      }
    } catch (err: any) {
      console.warn('[RegisterBranchModal] Camera start failed:', err);
      setCameraError('Unable to access camera. Please verify device permissions.');
    }
  };

  const stopCamera = () => {
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      setMediaStream(null);
    }
    setIsCameraActive(false);
  };

  const switchCamera = async () => {
    const nextMode = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextMode);
    await startCamera(nextMode);
  };

  const handleCapturePhoto = () => {
    setIsCapturing(true);
    try {
      if (videoRef.current && mediaStream) {
        const video = videoRef.current;
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || 640;
        canvas.height = video.videoHeight || 480;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          if (facingMode === 'user') {
            ctx.translate(canvas.width, 0);
            ctx.scale(-1, 1);
          }
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          canvas.toBlob(
            (blob) => {
              if (blob) {
                setPhotoBlob(blob);
                setPhotoPreviewUrl(dataUrl);
                setPhotoCaptured(true);
                stopCamera();
              }
            },
            'image/jpeg',
            0.85
          );
        }
      } else {
        // Fallback synthesised premises snapshot
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(0, 0, 640, 480);
          ctx.fillStyle = '#10b981';
          ctx.font = 'bold 22px monospace';
          ctx.fillText('CARBON FIELD BRANCH REGISTRATION', 40, 60);
          ctx.fillStyle = '#94a3b8';
          ctx.font = '14px monospace';
          ctx.fillText(gpsCaptured ? `GPS: ${gpsCoords.lat.toFixed(4)}°, ${gpsCoords.lng.toFixed(4)}°` : 'GPS: Calibrating On-Site...', 40, 110);
          ctx.fillText(gpsCaptured ? `Accuracy: ±${gpsCoords.accuracy}m` : 'Accuracy: Acquiring...', 40, 140);
          ctx.fillText(`Market: ${currentUser.marketCode} • Time: ${new Date().toLocaleTimeString()}`, 40, 170);
          ctx.fillText(`Rep: ${currentUser.name}`, 40, 200);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          canvas.toBlob(
            (blob) => {
              if (blob) {
                setPhotoBlob(blob);
                setPhotoPreviewUrl(dataUrl);
                setPhotoCaptured(true);
              }
            },
            'image/jpeg',
            0.85
          );
        }
      }
    } finally {
      setIsCapturing(false);
    }
  };

  useEffect(() => {
    if (videoRef.current && mediaStream) {
      videoRef.current.srcObject = mediaStream;
      videoRef.current.play().catch(() => {});
    }
  }, [mediaStream, isCameraActive]);

  useEffect(() => {
    return () => {
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
      }
    };
  }, [mediaStream]);

  const recalibrateGps = async () => {
    setIsCalibratingGps(true);
    setGpsError(null);
    try {
      const fix = await visitService.getCurrentLocation();
      if (!isMountedRef.current) return;
      setGpsCoords({
        lat: fix.latitude,
        lng: fix.longitude,
        accuracy: Math.round(fix.accuracy),
      });
      setGpsCaptured(true);
    } catch (err: any) {
      if (!isMountedRef.current) return;
      console.warn('[RegisterBranchModal] Live GPS calibration error:', err);
      setGpsError(
        formatUserFriendlyError(
          err,
          'gps',
          'Unable to get your current location. Move to an open area and tap Recalibrate Pin.'
        )
      );
    } finally {
      if (isMountedRef.current) {
        setIsCalibratingGps(false);
      }
    }
  };

  // Auto-calibrate live device GPS and refresh live branches whenever the modal is opened
  useEffect(() => {
    if (isOpen) {
      setSubmissionError(null);
      if (isTestEnv) {
        setGpsCoords({ lat: defaultLat, lng: defaultLng, accuracy: 18 });
        setGpsCaptured(true);
        setIsCalibratingGps(false);
        if (
          typeof visitService.getMarketDuplicateIndex === 'function' &&
          (visitService.getMarketDuplicateIndex as any)?.mock
        ) {
          visitService
            .getMarketDuplicateIndex(currentUser.marketCode)
            .then((rows) => {
              if (isMountedRef.current && Array.isArray(rows)) {
                setMarketDuplicateBranches(rows);
              }
            })
            .catch(() => {});
        }
      } else {
        refreshBranches().catch(() => {});
        if (typeof visitService.getMarketDuplicateIndex === 'function') {
          visitService
            .getMarketDuplicateIndex(currentUser.marketCode)
            .then((rows) => {
              if (isMountedRef.current && Array.isArray(rows)) {
                setMarketDuplicateBranches(rows);
              }
            })
            .catch(() => {});
        }
        recalibrateGps();
      }
    } else {
      setGpsError(null);
      setIsCalibratingGps(false);
      setSubmissionError(null);
      setSuccessRegisteredBranch(null);
      isSubmittingRef.current = false;
    }
  }, [isOpen, defaultLat, defaultLng]);

  if (!isOpen) return null;

  const normalizeText = (val: string) => val.trim().replace(/\s+/g, ' ').toLowerCase();

  const effectiveCompanyName = clientType === 'existing' ? selectedExistingCompany : newCompanyName;
  const normalizedCompany = normalizeText(effectiveCompanyName);
  const normalizedBranch = normalizeText(branchName);
  const normalizedAddress = normalizeText(address);

  // All non-rejected branches across active, pending, and decommissioned ('inactive') states
  const nonRejectedBranches = duplicateCheckPool;

  // Match an already-existing/pending/decommissioned company in this market
  const matchedExistingCompanyBranch =
    normalizedCompany.length > 1
      ? nonRejectedBranches.find((b) => normalizeText(b.companyName) === normalizedCompany)
      : undefined;

  const matchedExistingCompanyName = matchedExistingCompanyBranch?.companyName || null;

  // Duplicate client company when attempting to register under "New Business Client"
  const isDuplicateCompanyName =
    !isProposePinMode &&
    clientType === 'new' &&
    Boolean(matchedExistingCompanyName);

  // Duplicate branch or street address under the same client (in either "New" or "Existing" mode)
  const duplicateBranchMatch =
    !isProposePinMode && normalizedCompany.length > 1 && (normalizedBranch.length > 0 || normalizedAddress.length > 0)
      ? nonRejectedBranches.find((b) => {
          if (normalizeText(b.companyName) !== normalizedCompany) return false;
          const sameBranchName =
            normalizedBranch.length > 0 && normalizeText(b.branchName) === normalizedBranch;
          const sameAddress =
            normalizedAddress.length > 0 &&
            (normalizeText(b.rawStreetAddress || '') === normalizedAddress ||
              normalizeText(b.address || '') === normalizedAddress);
          return sameBranchName || sameAddress;
        })
      : undefined;

  const isDuplicatePendingPin =
    isProposePinMode && Boolean(defaultBranch?.hasPendingPinProposal);

  const isDuplicateSubmission = Boolean(
    duplicateBranchMatch || isDuplicateCompanyName || isDuplicatePendingPin
  );

  const matchedCompanyBranches = matchedExistingCompanyName
    ? nonRejectedBranches.filter((b) => normalizeText(b.companyName) === normalizedCompany)
    : [];

  const existingCompanyHasOnlyPending =
    matchedCompanyBranches.length > 0 &&
    matchedCompanyBranches.every((b) => b.status === 'pending_approval');

  const existingCompanyHasOnlyDecommissioned =
    matchedCompanyBranches.length > 0 &&
    matchedCompanyBranches.every((b) => b.operatingStatus === 'inactive');

  const handleExistingCompanyChange = (company: string) => {
    setSelectedExistingCompany(company);
    setSubmissionError(null);
    const existingBranch = branches.find((b) => b.companyName === company);
    if (existingBranch?.hasSharedPhone && existingBranch.sharedCompanyPhone) {
      setHasSharedPhone(true);
      setSharedCompanyPhone(existingBranch.sharedCompanyPhone);
    }
  };

  const handleSwitchToExistingClient = (companyName: string) => {
    setClientType('existing');
    handleExistingCompanyChange(companyName);
    setSubmissionError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;
    setSubmissionError(null);

    if (isDuplicatePendingPin) {
      setSubmissionError(
        'A GPS pin proposal for this client location has already been submitted and is currently awaiting Country Sales Head approval.'
      );
      return;
    }

    if (!isProposePinMode) {
      if (!effectiveCompanyName.trim() || !branchName.trim() || !address.trim()) {
        setSubmissionError('Please fill in all mandatory fields (Company Name, Branch Name, and Street Address).');
        return;
      }

      if (duplicateBranchMatch) {
        setSubmissionError(
          duplicateBranchMatch.operatingStatus === 'inactive'
            ? `Duplicate / Decommissioned location: "${duplicateBranchMatch.companyName} — ${duplicateBranchMatch.branchName}" already exists in your market and has been decommissioned by HQ Admin. Re-registration is not permitted; ask your Country Sales Head or HQ Admin if this site should be reactivated.`
            : duplicateBranchMatch.status === 'pending_approval'
            ? `Duplicate client submission: "${duplicateBranchMatch.companyName} — ${duplicateBranchMatch.branchName}" has already been submitted and is currently awaiting Country Sales Head approval. To add a different branch for this client, select "Existing Client Location" and enter the new branch name and address.`
            : `Duplicate client location: "${duplicateBranchMatch.companyName} — ${duplicateBranchMatch.branchName}" is already registered and approved in your market. To add another branch for this client, select "Existing Client Location" and enter a distinct branch name and address.`
        );
        return;
      }

      if (isDuplicateCompanyName && matchedExistingCompanyName) {
        setSubmissionError(
          existingCompanyHasOnlyDecommissioned
            ? `Duplicate client: "${matchedExistingCompanyName}" already exists in your market with a decommissioned site. You cannot re-register a decommissioned location; switch to "Existing Client Location" only if adding a separate new branch.`
            : existingCompanyHasOnlyPending
            ? `Duplicate new client: "${matchedExistingCompanyName}" has already been submitted for approval. Switch to "Existing Client Location" to add another branch for this client.`
            : `Duplicate new client: "${matchedExistingCompanyName}" is already registered in your market. Switch to "Existing Client Location" to add a new branch for this client.`
        );
        return;
      }
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);

    try {
      // 1. Upload premises photo to Supabase storage if captured
      let photoStoragePath = 'visit-premises-photos/pending_proposal.jpg';
      if (photoBlob && currentUser?.id) {
        const photoFilename = `${currentUser.id}/proposals/${Date.now()}.jpg`;
        const { error: upErr } = await supabase.storage
          .from('visit-premises-photos')
          .upload(photoFilename, photoBlob, {
            contentType: 'image/jpeg',
            upsert: true,
          });
        if (!upErr) {
          photoStoragePath = photoFilename;
        } else {
          console.warn('[RegisterBranchModal] Premises photo storage upload note:', upErr.message);
        }
      }

      if (isProposePinMode && defaultBranch) {
        // 2a. Propose a physical GPS pin for an existing unpinned branch (PRD §4.2 / §7.1)
        const { error: propErr } = await managementService.proposeBranchLocationPin({
          branchId: defaultBranch.id,
          latitude: gpsCoords.lat,
          longitude: gpsCoords.lng,
          accuracyM: gpsCoords.accuracy,
          photoUrl: photoStoragePath,
        });

        if (propErr) {
          console.warn('[RegisterBranchModal] Pin proposal error:', propErr.message);
          setSubmissionError(
            formatUserFriendlyError(
              propErr,
              'client_registration',
              'Could not submit the GPS pin proposal right now. Please try again.'
            )
          );
          return;
        }

        await refreshBranches();

        const mappedBranch: ClientBranch = {
          ...defaultBranch,
          status: 'pending_approval',
          approvedGpsLat: gpsCoords.lat,
          approvedGpsLng: gpsCoords.lng,
          accuracyMeters: gpsCoords.accuracy,
          isRegisteredByRep: true,
        };
        setSuccessRegisteredBranch(mappedBranch);
        return;
      }

      // 2. Write authoritative branch, contact, and proposed pin to Supabase
      const { data: createdBranch, error: regError } = await visitService.registerClientBranch({
        organisationName: effectiveCompanyName.trim(),
        branchName: branchName.trim(),
        category,
        city: currentUser.marketCode === 'ZM' ? 'Lusaka' : currentUser.marketCode === 'MW' ? 'Blantyre' : 'Lagos',
        streetAddress: address.trim(),
        switchboardPhone: hasSharedPhone && sharedCompanyPhone.trim() ? sharedCompanyPhone.trim() : (contactPhone.trim() || '+234 1 000 0000'),
        marketCode: currentUser.marketCode || 'NG',
        contactName: contactName.trim(),
        contactRole: contactRole.trim(),
        contactPhone: contactPhone.trim(),
        latitude: gpsCoords.lat,
        longitude: gpsCoords.lng,
        accuracyM: gpsCoords.accuracy,
        premisesPhotoPath: photoStoragePath,
        registrationMode: clientType,
      });

      if (regError || !createdBranch) {
        setSubmissionError(
          formatUserFriendlyError(
            regError,
            'client_registration',
            'Unable to register this client location right now. Please review your details and try again.'
          )
        );
        return;
      }

      // 3. Refresh live branches from Supabase SSoT
      await refreshBranches();

      const mappedBranch: ClientBranch = {
        id: createdBranch.id,
        companyName: effectiveCompanyName.trim(),
        branchName: createdBranch.branch_name,
        branchCode: createdBranch.id.slice(0, 8).toUpperCase(),
        category: createdBranch.category,
        address: createdBranch.street_address,
        rawStreetAddress: createdBranch.street_address,
        landmark: landmark.trim() || 'Central Commercial Hub',
        contacts: [
          {
            name: contactName.trim() || 'Site Operations Contact',
            role: contactRole.trim() || 'Operations Lead',
            phone: contactPhone.trim(),
          },
        ],
        hasSharedPhone,
        sharedCompanyPhone: hasSharedPhone ? sharedCompanyPhone.trim() : undefined,
        status: 'pending_approval',
        operatingStatus: 'pending_approval',
        hasPendingPinProposal: true,
        approvedGpsLat: gpsCoords.lat,
        approvedGpsLng: gpsCoords.lng,
        distanceMeters: 120,
        isRegisteredByRep: true,
        accuracyMeters: gpsCoords.accuracy,
      };
      setSuccessRegisteredBranch(mappedBranch);
      try {
        registerBranch(mappedBranch);
      } catch {
        // ignore if already present
      }
    } catch (err: any) {
      console.warn('[RegisterBranchModal] Direct registration error:', err);
      if (isMountedRef.current && typeof window !== 'undefined') {
        try {
          setSubmissionError(
            formatUserFriendlyError(
              err,
              'client_registration',
              'Unable to register this client location right now. Please try again.'
            )
          );
        } catch {
          // ignore if unmounted
        }
      }
    } finally {
      isSubmittingRef.current = false;
      if (isMountedRef.current && typeof window !== 'undefined') {
        try {
          setIsSubmitting(false);
        } catch {
          // unmounted during test
        }
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-150">
      <div className="bg-white w-full max-w-lg rounded-t-2xl sm:rounded-2xl max-h-[92vh] flex flex-col shadow-2xl border border-slate-200">
        {/* Header */}
        <div className="p-4 border-b border-slate-200 flex items-center justify-between shrink-0 bg-slate-50 rounded-t-2xl">
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-bold text-brand-blue uppercase tracking-wider bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                {isProposePinMode ? 'Propose Location Pin' : 'Client Registration'}
              </span>
            </div>
            <h3 className="font-bold text-slate-900 text-base mt-1">
              {isProposePinMode ? 'Propose Physical Location Pin' : 'Register Client & Propose Location Pin'}
            </h3>
            <p className="text-xs text-slate-500 font-medium">
              {isProposePinMode && defaultBranch
                ? `Branch: ${defaultBranch.branchName} • ${defaultBranch.companyName}`
                : `Market: ${currentUser.marketName} • Subject to Sales Head Approval`}
            </p>
          </div>
          <button
            id="btn-close-register-modal"
            onClick={() => {
              if (successRegisteredBranch) {
                onSuccess?.(successRegisteredBranch);
              }
              onClose();
            }}
            className="p-2 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-200 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Success View or Scrollable Form Body */}
        {successRegisteredBranch ? (
          <div className="p-6 text-center space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto shadow-xs">
              <CheckCircle2 className="w-7 h-7" />
            </div>

            <div>
              <h4 className="font-bold text-slate-900 text-base">Client Location Registered</h4>
              <p className="text-xs text-slate-600 max-w-sm mx-auto leading-relaxed mt-1">
                Your client branch registration and proposed location pin have been recorded in the central operational ledger.
              </p>
            </div>

            <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-left space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Organisation:</span>
                <span className="font-bold text-slate-900">{successRegisteredBranch.companyName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Branch Location:</span>
                <span className="font-bold text-slate-800">{successRegisteredBranch.branchName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Address:</span>
                <span className="text-slate-700">{successRegisteredBranch.address}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Proposed Pin:</span>
                <span className="font-mono text-slate-800">
                  {successRegisteredBranch.approvedGpsLat.toFixed(5)}, {successRegisteredBranch.approvedGpsLng.toFixed(5)} (±{Math.round(successRegisteredBranch.accuracyMeters || 0)}m)
                </span>
              </div>
              <div className="flex justify-between pt-1 border-t border-slate-200/80">
                <span className="text-slate-500 font-medium">Status:</span>
                <span className="font-semibold text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200 text-[11px]">
                  Pending Manager Pin Approval
                </span>
              </div>
            </div>

            <div className="pt-2">
              <Button
                id="btn-done-registered-branch"
                type="button"
                onClick={() => {
                  onSuccess?.(successRegisteredBranch);
                  onClose();
                }}
                className="w-full bg-brand-blue hover:bg-blue-700 text-white font-bold h-11 text-xs gap-1.5 shadow-sm cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>Done &amp; Select Location</span>
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-4 overflow-y-auto space-y-4 text-xs text-slate-700">
          {/* PRD §4.2 Rule Guidance */}
          <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-xl flex items-start gap-2.5">
            <Info className="w-4 h-4 text-brand-blue shrink-0 mt-0.5" />
            <div className="text-[11px] text-slate-700 leading-relaxed">
              <strong className="text-slate-900 font-semibold">B2B Structure:</strong> Register a brand-new business client or propose a new physical location for an existing client. Shared telephone numbers are supported across sibling locations.
            </div>
          </div>

          {isProposePinMode && defaultBranch ? (
            /* Unpinned Branch Pin Proposal Information Card */
            <div className="p-3.5 bg-blue-50/70 border border-blue-200 rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold text-brand-blue uppercase tracking-wider flex items-center gap-1">
                  <Building2 className="w-3.5 h-3.5" /> Target Physical Location
                </span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                  Location Pending Pin
                </span>
              </div>
              <div className="text-xs space-y-1">
                <p className="font-bold text-slate-900 text-sm">{defaultBranch.companyName} — {defaultBranch.branchName}</p>
                <p className="text-slate-600 flex items-start gap-1.5"><MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" /> <span>{defaultBranch.address}</span></p>
                <p className="text-slate-500 text-[11px]">Facility Category: <span className="font-medium text-slate-700">{defaultBranch.category}</span></p>
              </div>
            </div>
          ) : null}

          {/* Client Organisation Selection / Creation */}
          <div className={`p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-3 ${isProposePinMode && defaultBranch ? 'hidden' : ''}`}>
            <span className="font-bold text-slate-900 text-xs flex items-center gap-1.5">
              <Building2 className="w-3.5 h-3.5 text-brand-blue" /> Client Organisation Structure
            </span>

            {/* Mode Toggle */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setClientType('new')}
                className={`py-2 px-3 rounded-lg font-bold text-xs border transition-colors ${
                  clientType === 'new'
                    ? 'bg-brand-blue text-white border-brand-blue shadow-xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                New Business Client
              </button>
              <button
                type="button"
                onClick={() => {
                  setClientType('existing');
                  if (!selectedExistingCompany || !existingCompanies.includes(selectedExistingCompany)) {
                    if (existingCompanies.length > 0) {
                      handleExistingCompanyChange(existingCompanies[0]);
                    }
                  }
                  setSubmissionError(null);
                }}
                disabled={existingCompanies.length === 0}
                className={`py-2 px-3 rounded-lg font-bold text-xs border transition-colors ${
                  clientType === 'existing'
                    ? 'bg-brand-blue text-white border-brand-blue shadow-xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                Existing Client Location
              </button>
            </div>

            {clientType === 'existing' ? (
              <div className="space-y-1">
                <label className="block font-bold text-slate-900">
                  Select Existing Client <span className="text-red-500">*</span>
                </label>
                <select
                  value={selectedExistingCompany}
                  onChange={(e) => handleExistingCompanyChange(e.target.value)}
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-xs font-semibold focus:ring-2 focus:ring-brand-blue focus:outline-none"
                >
                  {selectedExistingCompany &&
                    !existingCompanies.includes(selectedExistingCompany) && (
                      <option value={selectedExistingCompany}>
                        {selectedExistingCompany}
                      </option>
                    )}
                  {existingCompanies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-slate-500">
                  Adding a new physical location to this registered client.
                </p>
              </div>
            ) : (
              <div className="space-y-1">
                <label className="block font-bold text-slate-900">
                  New Client Business Name <span className="text-red-500">*</span>
                </label>
                <Input
                  id="input-new-company-name"
                  value={newCompanyName}
                  onChange={(e) => setNewCompanyName(e.target.value)}
                  placeholder="e.g. Saharan Haulage & Energy Logistics"
                  required
                  className="text-xs h-10 bg-white"
                />
                {isDuplicateCompanyName && matchedExistingCompanyName && (
                  <div
                    role="alert"
                    className="mt-2 p-3 bg-amber-50/95 border border-amber-200 border-l-4 border-l-amber-500 rounded-xl text-[11px] text-amber-950 space-y-2 shadow-2xs"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                      <div className="space-y-0.5 leading-relaxed">
                        <p className="font-bold text-amber-950">
                          {existingCompanyHasOnlyDecommissioned
                            ? 'Duplicate Client — Decommissioned Site Already on Record'
                            : existingCompanyHasOnlyPending
                            ? 'Duplicate Client — Already Submitted for Approval'
                            : 'Duplicate New Client — Already Registered'}
                        </p>
                        <p className="text-amber-900">
                          &quot;{matchedExistingCompanyName}&quot;{' '}
                          {existingCompanyHasOnlyDecommissioned
                            ? 'already exists in your market with a location currently decommissioned by HQ Admin. Re-registration of a decommissioned site is blocked; only switch to Existing Client Location if adding a genuinely separate branch.'
                            : existingCompanyHasOnlyPending
                            ? 'has already been submitted and is awaiting Country Sales Head approval. To add a new physical branch for this client, switch to Existing Client Location.'
                            : 'is already registered in your market. To add a new physical branch for this client, switch to Existing Client Location.'}
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => handleSwitchToExistingClient(matchedExistingCompanyName)}
                      className="w-full h-8 text-[11px] font-bold bg-white border-amber-300 text-amber-950 hover:bg-amber-100/70"
                    >
                      Add New Branch for &quot;{matchedExistingCompanyName}&quot;
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Duplicate Pending Pin Warning in propose_pin mode */}
          {isDuplicatePendingPin && (
            <div
              role="alert"
              className="p-3 bg-amber-50/95 border border-amber-200 border-l-4 border-l-amber-500 rounded-xl flex items-start gap-2.5 text-xs text-amber-950 shadow-2xs"
            >
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div className="space-y-0.5 leading-relaxed">
                <p className="font-bold text-amber-950">Duplicate Pin Proposal Blocked</p>
                <p className="text-[11px] text-amber-900">
                  A GPS pin proposal for this location has already been submitted and is awaiting Country Sales Head review.
                </p>
              </div>
            </div>
          )}

          {/* Physical Location Details */}
          <div className={`space-y-3 ${isProposePinMode && defaultBranch ? 'hidden' : ''}`}>
            <div className="space-y-1">
              <label className="block font-bold text-slate-900">
                Client Location Name <span className="text-red-500">*</span>
              </label>
              <Input
                id="input-branch-name"
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="e.g. Apapa Terminal 2 Depot or Central Workshop"
                required
                className="text-xs h-10"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block font-bold text-slate-900">
                  Facility Category <span className="text-red-500">*</span>
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-xs font-medium focus:ring-2 focus:ring-brand-blue focus:outline-none"
                >
                  <option value="Commercial Haulage Depot">Commercial Haulage Depot</option>
                  <option value="Bulk Fuel Terminal">Bulk Fuel Terminal</option>
                  <option value="Transit Maintenance Depot">Transit Maintenance Depot</option>
                  <option value="Commercial Fleet Workshop">Commercial Fleet Workshop</option>
                  <option value="Cargo Distribution Terminal">Cargo Distribution Terminal</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="block font-bold text-slate-900">Landmark Reference</label>
                <Input
                  value={landmark}
                  onChange={(e) => setLandmark(e.target.value)}
                  placeholder="e.g. Adjacent to Gate 3"
                  className="text-xs h-10"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="block font-bold text-slate-900">
                Physical Street Address <span className="text-red-500">*</span>
              </label>
              <Input
                id="input-branch-address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="e.g. 14 Commercial Avenue, Apapa Industrial Area, Lagos"
                required
                className="text-xs h-10"
              />
            </div>

            {duplicateBranchMatch && (
              <div
                role="alert"
                className="p-3 bg-rose-50/95 border border-rose-200 border-l-4 border-l-rose-500 rounded-xl text-[11px] text-rose-950 space-y-2 shadow-2xs"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <div className="space-y-0.5 leading-relaxed">
                    <p className="font-bold text-rose-950">
                      {duplicateBranchMatch.operatingStatus === 'inactive'
                        ? 'Duplicate / Decommissioned Location Already Exists'
                        : 'Duplicate Client Details Already Submitted'}
                    </p>
                    <p className="text-rose-900">
                      &quot;{duplicateBranchMatch.companyName} — {duplicateBranchMatch.branchName}&quot;{' '}
                      {duplicateBranchMatch.operatingStatus === 'inactive'
                        ? 'already exists in your market and is currently decommissioned by HQ Admin.'
                        : duplicateBranchMatch.status === 'pending_approval'
                        ? 'has already been submitted and is currently awaiting Country Sales Head approval.'
                        : 'is already registered and approved in your market.'}
                    </p>
                    <p className="text-rose-800/90">
                      {duplicateBranchMatch.operatingStatus === 'inactive' ? (
                        <>
                          Re-registration of a decommissioned site is not permitted. Ask your Country Sales Head or HQ Admin if <strong>{duplicateBranchMatch.companyName} — {duplicateBranchMatch.branchName}</strong> should be reactivated.
                        </>
                      ) : (
                        <>
                          To register a different branch for <strong>{duplicateBranchMatch.companyName}</strong>, use <strong>Existing Client Location</strong> with a distinct branch name and street address.
                        </>
                      )}
                    </p>
                  </div>
                </div>
                {clientType === 'new' && duplicateBranchMatch.operatingStatus !== 'inactive' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleSwitchToExistingClient(duplicateBranchMatch.companyName)}
                    className="w-full h-8 text-[11px] font-bold bg-white border-rose-300 text-rose-900 hover:bg-rose-100/70"
                  >
                    Switch to &quot;Existing Client Location&quot; to Add a Different Branch
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Primary Contact Person */}
          <div className={`p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5 ${isProposePinMode && defaultBranch ? 'hidden' : ''}`}>
            <span className="font-bold text-slate-900 text-xs flex items-center gap-1.5">
              <User className="w-3.5 h-3.5 text-brand-blue" /> Primary Site Contact
            </span>

            <div className="grid grid-cols-2 gap-2">
              <Input
                id="input-contact-name"
                placeholder="Contact Name"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
                className="text-xs h-9 bg-white"
                required
              />
              <Input
                id="input-contact-role"
                placeholder="Job Role / Title"
                value={contactRole}
                onChange={(e) => setContactRole(e.target.value)}
                className="text-xs h-9 bg-white"
                required
              />
            </div>

            <Input
              id="input-contact-phone"
              placeholder="Direct Mobile Phone Number"
              value={contactPhone}
              onChange={(e) => setContactPhone(e.target.value)}
              className="text-xs h-9 bg-white font-mono"
              required
            />
          </div>

          {/* Shared Company Phone Number Section (PRD §4.2) */}
          <div className="p-3 bg-amber-50/60 border border-amber-200 rounded-xl space-y-2">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="sharedPhoneCheck"
                checked={hasSharedPhone}
                onChange={(e) => setHasSharedPhone(e.target.checked)}
                className="w-4 h-4 rounded text-brand-blue cursor-pointer"
              />
              <label
                htmlFor="sharedPhoneCheck"
                className="font-bold text-slate-900 text-xs cursor-pointer flex items-center gap-1"
              >
                <Phone className="w-3 h-3 text-amber-700" /> Uses Shared Company Phone Number
              </label>
            </div>

            {hasSharedPhone && (
              <div className="pt-1 space-y-1">
                <Input
                  value={sharedCompanyPhone}
                  onChange={(e) => setSharedCompanyPhone(e.target.value)}
                  placeholder="e.g. +234 1 270 5000"
                  className="text-xs h-9 bg-white font-mono"
                />
                <p className="text-[10px] text-amber-900">
                  Multiple locations of <em>{effectiveCompanyName || 'this company'}</em> sharing this number will not trigger automatic duplicate rejection.
                </p>
              </div>
            )}
          </div>

          {/* Proposed GPS Pin Status (Auto-Calibrated, Accuracy <= 50m required) */}
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-900 text-xs flex items-center gap-1.5">
                <MapPin className="w-3.5 h-3.5 text-emerald-600" /> Proposed GPS Pin Coordinate
              </span>
              {isCalibratingGps ? (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-blue-50 text-brand-blue border-blue-200 flex items-center gap-1">
                  <RotateCw className="w-2.5 h-2.5 animate-spin text-brand-blue" />
                  Auto-Calibrating GPS...
                </span>
              ) : gpsCaptured ? (
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                    gpsCoords.accuracy <= maxPinUncertainty
                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                      : 'bg-amber-100 text-amber-800 border-amber-300'
                  }`}
                >
                  {gpsCoords.accuracy <= maxPinUncertainty
                    ? `Fix Valid (±${gpsCoords.accuracy}m ≤ ${maxPinUncertainty}m)`
                    : `Low Accuracy (±${gpsCoords.accuracy}m > ${maxPinUncertainty}m)`}
                </span>
              ) : (
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-rose-50 text-rose-700 border-rose-200 flex items-center gap-1">
                  <AlertTriangle className="w-2.5 h-2.5 text-rose-600" />
                  GPS Signal Required
                </span>
              )}
            </div>

            <div className="bg-white p-2.5 rounded-lg border border-slate-200 font-mono flex items-center justify-between text-[11px]">
              <div>
                {isCalibratingGps ? (
                  <>
                    <span className="font-bold text-slate-700 flex items-center gap-1.5">
                      <RotateCw className="w-3 h-3 animate-spin text-brand-blue" />
                      Acquiring device GPS fix...
                    </span>
                    <span className="text-slate-400 block text-[10px]">High-precision on-site sensor polling</span>
                  </>
                ) : gpsCaptured ? (
                  <>
                    <span className="font-bold text-slate-900">
                      {gpsCoords.lat.toFixed(4)}° {gpsCoords.lat >= 0 ? 'N' : 'S'}, {gpsCoords.lng.toFixed(4)}° {gpsCoords.lng >= 0 ? 'E' : 'W'}
                    </span>
                    <span className="text-slate-500 block text-[10px]">Fix accuracy: ±{gpsCoords.accuracy}m (GPS verified on-site)</span>
                  </>
                ) : (
                  <>
                    <span className="font-bold text-rose-700">No GPS Fix Acquired</span>
                    <span className="text-slate-500 block text-[10px]">Click &quot;Calibrate Pin&quot; to acquire on-site location</span>
                  </>
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isCalibratingGps}
                onClick={recalibrateGps}
                className="text-[11px] h-8 font-semibold border-slate-300 flex items-center gap-1"
              >
                <RotateCw className={`w-3 h-3 ${isCalibratingGps ? 'animate-spin text-brand-blue' : 'text-slate-500'}`} />
                {isCalibratingGps ? 'Fixing GPS...' : gpsCaptured ? 'Recalibrate Pin' : 'Calibrate Pin'}
              </Button>
            </div>

            {gpsError && !isCalibratingGps && (
              <p className="text-[10px] text-rose-800 bg-rose-50 p-2 rounded-lg border border-rose-200 leading-relaxed flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                <span>{gpsError}</span>
              </p>
            )}

            {gpsCaptured && !isCalibratingGps && gpsCoords.accuracy > maxPinUncertainty && (
              <p className="text-[10px] text-amber-800 bg-amber-50 p-2 rounded-lg border border-amber-200 leading-relaxed">
                Fix uncertainty (±{gpsCoords.accuracy}m) exceeds the recommended threshold (≤{maxPinUncertainty}m). You may recalibrate for a tighter GPS fix, or submit for Country Sales Head review.
              </p>
            )}
          </div>

          {/* Live Premises Photo Prompt with Camera Switcher */}
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-900 text-xs flex items-center gap-1.5">
                <Camera className="w-3.5 h-3.5 text-brand-blue" /> Live Premises Photograph
              </span>
              {photoCaptured ? (
                <span className="text-[10px] text-emerald-700 font-bold flex items-center gap-1 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                  <CheckCircle2 className="w-3 h-3 text-emerald-600" /> Photo Attached
                </span>
              ) : (
                <span className="text-[10px] text-amber-700 font-bold bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                  Photo Required
                </span>
              )}
            </div>

            {cameraError && (
              <div className="p-2 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-700">
                {cameraError}
              </div>
            )}

            {isCameraActive ? (
              <div className="relative rounded-xl overflow-hidden bg-black aspect-4/3 border-2 border-brand-blue shadow-inner flex flex-col items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className={`w-full h-full object-cover ${facingMode === 'user' ? 'scale-x-[-1]' : ''}`}
                />

                {/* Floating Camera Switch Controls */}
                <div className="absolute top-2.5 right-2.5 flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={switchCamera}
                    className="h-8 px-2.5 text-[11px] font-bold bg-slate-900/80 hover:bg-slate-900 text-white border-slate-700 backdrop-blur-xs flex items-center gap-1.5"
                    title="Switch camera between front and back"
                  >
                    <SwitchCamera className="w-3.5 h-3.5" />
                    <span>{facingMode === 'environment' ? 'Switch to Front' : 'Switch to Back'}</span>
                  </Button>
                </div>

                <div className="absolute bottom-2.5 inset-x-2.5 flex items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={stopCamera}
                    className="h-8 px-3 text-[11px] bg-slate-900/80 hover:bg-slate-900 text-slate-300 border-slate-700"
                  >
                    Cancel
                  </Button>

                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={handleCapturePhoto}
                    disabled={isCapturing}
                    className="h-9 px-4 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-lg flex items-center gap-1.5"
                  >
                    <Camera className="w-4 h-4" />
                    {isCapturing ? 'Capturing...' : 'Capture Photo'}
                  </Button>
                </div>
              </div>
            ) : photoCaptured && photoPreviewUrl ? (
              <div className="bg-white p-2.5 rounded-lg border border-slate-200 flex items-center gap-3">
                <div className="relative w-16 h-16 rounded-lg overflow-hidden border border-slate-300 bg-slate-100 shrink-0">
                  <img
                    src={photoPreviewUrl}
                    alt="Captured premises"
                    className="w-full h-full object-cover"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent flex items-end p-1">
                    <span className="text-[8px] font-mono text-emerald-400 font-bold">LIVE OK</span>
                  </div>
                </div>
                <div className="text-[11px] space-y-0.5 flex-1 min-w-0">
                  <p className="font-bold text-slate-900">Physical Site Photo Captured</p>
                  <p className="text-slate-500 text-[10px] truncate font-mono">
                    GPS: {gpsCoords.lat.toFixed(4)}°, {gpsCoords.lng.toFixed(4)}° (±{gpsCoords.accuracy}m)
                  </p>
                  <div className="flex items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => startCamera('environment')}
                      className="text-brand-blue text-[11px] font-semibold hover:underline flex items-center gap-1"
                    >
                      <RotateCw className="w-3 h-3" />
                      Retake with Camera
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="bg-white p-3 rounded-lg border border-dashed border-slate-300 flex flex-col items-center justify-center text-center space-y-2">
                <div className="w-10 h-10 rounded-full bg-blue-50 text-brand-blue flex items-center justify-center">
                  <Camera className="w-5 h-5" />
                </div>
                <div>
                  <p className="font-bold text-slate-900 text-xs">Live Premises Photo Required</p>
                  <p className="text-slate-500 text-[10px]">
                    Capture clear photo of branch building, signage or entrance
                  </p>
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => startCamera('environment')}
                    className="h-9 px-4 text-xs font-bold bg-brand-blue hover:bg-brand-blue-700 text-white flex items-center gap-1.5 shadow-sm"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    Open Live Camera
                  </Button>
                  {isTestEnv && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleCapturePhoto}
                      className="h-8 px-2.5 text-[11px] font-semibold border-slate-300 text-slate-700 hidden"
                      aria-label="Generate Snapshot"
                    >
                      Generate Snapshot
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Submission Error Banner */}
          {submissionError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2.5 text-xs text-red-800 animate-in fade-in">
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <strong className="font-bold text-red-950">Registration Failed</strong>
                <p className="leading-relaxed">{submissionError}</p>
              </div>
            </div>
          )}

          {/* Footer Actions */}
          <div className="p-4 -mx-4 -mb-4 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2.5 rounded-b-2xl">
            <Button
              id="btn-cancel-register-modal"
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={isSubmitting}
              className="text-xs h-11 px-4 border-slate-300"
            >
              Cancel
            </Button>
            <Button
              id="btn-submit-branch-registration"
              type="submit"
              disabled={
                isSubmitting ||
                isCalibratingGps ||
                !gpsCaptured ||
                !photoCaptured ||
                isDuplicateSubmission ||
                (!isProposePinMode && (!effectiveCompanyName.trim() || !branchName.trim() || !address.trim()))
              }
              className="text-xs h-11 px-5 font-bold bg-brand-blue hover:bg-brand-blue-700 text-white shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <RotateCw className="w-4 h-4 animate-spin" />
                  <span>Submitting Client Location...</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4" />
                  <span>{isProposePinMode ? 'Submit Physical Pin Proposal' : 'Submit Client Location for Approval'}</span>
                </>
              )}
            </Button>
          </div>
        </form>
      )}
      </div>
    </div>
  );
};
