import React, { useState, useEffect } from 'react';
import { 
  X, 
  Volume2, 
  Music, 
  Sliders, 
  Subtitles, 
  ShieldCheck, 
  Key, 
  Film, 
  Eye, 
  Check, 
  Sparkles,
  Youtube,
  Zap,
  Cpu,
  Cloud,
  RefreshCw,
  Copy,
  Terminal
} from 'lucide-react';
import { RecapProject, BgmTheme, AIProvider } from '../types/recap';

interface GlobalSettingsDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  settings: RecapProject['settings'];
  onUpdateSettings: (s: RecapProject['settings']) => void;
  openRouterKey: string;
  onUpdateOpenRouterKey: (key: string) => void;
  geminiKey?: string;
  onUpdateGeminiKey?: (key: string) => void;
  nvidiaKey?: string;
  onUpdateNvidiaKey?: (key: string) => void;
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}

const VOICES = [
  {
    id: 'cloned_voice',
    name: 'Cloned Voice (Kokoro-82M • approved v2 chain)',
    desc: 'Your enrolled voice with the approved presets. This is the only narrator the studio renders.'
  }
];

const BGM_THEMES: { id: BgmTheme; name: string; desc: string }[] = [
  { id: 'epic_action', name: 'Epic Action', desc: 'Driving cinematic chord progression & sub bass' },
  { id: 'dark_suspense', name: 'Dark Suspense', desc: 'Dungeon crawler tension & sub pulse' },
  { id: 'hype_combat', name: 'Hype Combat', desc: 'Fast arpeggiated synth drive' },
  { id: 'ambient_lore', name: 'Ambient Lore', desc: 'Ethereal pad progression' },
  { id: 'none', name: 'No Background Music', desc: 'Muted BGM' }
];

export const GlobalSettingsDrawer: React.FC<GlobalSettingsDrawerProps> = ({
  isOpen,
  onClose,
  settings,
  onUpdateSettings,
  openRouterKey,
  onUpdateOpenRouterKey,
  geminiKey = '',
  onUpdateGeminiKey,
  nvidiaKey = '',
  onUpdateNvidiaKey,
  aiProviderStatus = { gemini: false, nvidia: false, openrouter: false, checking: true }
}) => {
  const [keyInput, setKeyInput] = useState(openRouterKey);
  const [geminiKeyInput, setGeminiKeyInput] = useState(geminiKey);
  const [nvidiaKeyInput, setNvidiaKeyInput] = useState(nvidiaKey);
  const [isSavedKey, setIsSavedKey] = useState(false);
  const [isSavedGeminiKey, setIsSavedGeminiKey] = useState(false);
  const [isSavedNvidiaKey, setIsSavedNvidiaKey] = useState(false);

  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const aiProvider: AIProvider = settings.aiProvider || 'cloud';

  if (!isOpen) return null;

  const handleSaveKey = () => {
    onUpdateOpenRouterKey(keyInput.trim());
    setIsSavedKey(true);
    setTimeout(() => setIsSavedKey(false), 2000);
  };

  const handleSaveGeminiKey = () => {
    if (onUpdateGeminiKey) {
      onUpdateGeminiKey(geminiKeyInput.trim());
      setIsSavedGeminiKey(true);
      setTimeout(() => setIsSavedGeminiKey(false), 2000);
    }
  };

  const handleSaveNvidiaKey = () => {
    if (onUpdateNvidiaKey) {
      onUpdateNvidiaKey(nvidiaKeyInput.trim());
      setIsSavedNvidiaKey(true);
      setTimeout(() => setIsSavedNvidiaKey(false), 2000);
    }
  };

  const copyCommand = (cmd: string) => {
    navigator.clipboard.writeText(cmd);
    setCopiedCmd(cmd);
    setTimeout(() => setCopiedCmd(null), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs transition-opacity">
      <div className="w-full max-w-md bg-[#0f1117] border-l border-gray-800 h-full flex flex-col shadow-2xl overflow-y-auto">
        
        {/* Header */}
        <div className="p-4 border-b border-gray-800 flex items-center justify-between sticky top-0 bg-[#0f1117]/95 backdrop-blur-md z-10">
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-amber-500" />
            <span className="font-extrabold text-sm text-white">Studio Engine Settings</span>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-gray-800 text-gray-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Settings Body */}
        <div className="p-5 flex flex-col gap-6 text-xs text-gray-200">
          
          {/* Section 0: AI Engine Selection (Local vs Cloud) */}
          <div className="flex flex-col gap-3 p-3.5 rounded-xl bg-gradient-to-br from-gray-900 via-gray-900/90 to-amber-950/20 border border-amber-500/30">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-[11px] font-extrabold text-amber-400 uppercase tracking-wider">
                <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                AI Inference Engine
              </div>
              <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${aiProvider === 'local' ? 'bg-emerald-950 text-emerald-400 border border-emerald-800' : 'bg-blue-950 text-blue-400 border border-blue-800'}`}>
                {aiProvider === 'local' ? '⚡ 100% Local (AMD CPU)' : '☁️ Cloud API'}
              </span>
            </div>

            {/* Provider Switcher Tabs */}
            <div className="grid grid-cols-2 gap-2 p-1 bg-black/40 rounded-lg border border-gray-800">
              <button
                type="button"
                onClick={() => onUpdateSettings({ ...settings, aiProvider: 'cloud' })}
                className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md font-bold text-xs transition-all cursor-pointer ${
                  aiProvider === 'cloud'
                    ? 'bg-blue-600 text-white shadow-md'
                    : 'text-gray-400 hover:text-white hover:bg-gray-800/60'
                }`}
              >
                <Cloud className="w-3.5 h-3.5" />
                Cloud API
              </button>
            </div>

          {/* Cloud-only engine */}
          <p className="text-[11px] text-gray-400 leading-relaxed pt-1">
            Using cloud endpoints (Gemini 2.5 Flash with OpenRouter failover).
          </p>
        </div>

          {/* Section 1: Voice & Narrator */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-[11px] font-extrabold text-amber-400 uppercase tracking-wider">
              <Volume2 className="w-3.5 h-3.5" />
              Narrator Voice & Speed
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[11px] font-bold text-gray-400">Narrator Voice</label>
              <select
                value={settings.voice}
                onChange={(e) => onUpdateSettings({ ...settings, voice: e.target.value })}
                className="w-full bg-gray-900 border border-gray-700 rounded-lg p-2.5 text-xs text-white focus:outline-none focus:border-amber-500"
              >
                {VOICES.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-gray-400 text-[10px]">
                  <span>Voice Pacing Speed</span>
                  <span className="font-bold text-white">{settings.voiceSpeed.toFixed(2)}x</span>
                </div>
                <input
                  type="range"
                  min="0.7"
                  max="1.9"
                  step="0.02"
                  value={settings.voiceSpeed}
                  onChange={(e) => onUpdateSettings({ ...settings, voiceSpeed: parseFloat(e.target.value) })}
                  className="accent-amber-500 cursor-pointer"
                />
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-gray-400 text-[10px]">
                  <span>Voice Pitch</span>
                  <span className="font-bold text-white">{settings.voicePitch > 0 ? `+${settings.voicePitch}` : settings.voicePitch}Hz</span>
                </div>
                <input
                  type="range"
                  min="-6"
                  max="6"
                  step="1"
                  value={settings.voicePitch}
                  onChange={(e) => onUpdateSettings({ ...settings, voicePitch: parseInt(e.target.value) })}
                  className="accent-amber-500 cursor-pointer"
                />
              </div>
            </div>
          </div>

          {/* Section 2: Background Music & Audio Ducking */}
          <div className="flex flex-col gap-3 pt-3 border-t border-gray-800">
            <div className="flex items-center gap-2 text-[11px] font-extrabold text-amber-400 uppercase tracking-wider">
              <Music className="w-3.5 h-3.5" />
              BGM & Audio Ducking
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[11px] font-bold text-gray-400">Cinematic BGM Theme</label>
              <select
                value={settings.bgmTheme}
                onChange={(e) => onUpdateSettings({ ...settings, bgmTheme: e.target.value as BgmTheme })}
                className="w-full bg-gray-900 border border-gray-700 rounded-lg p-2.5 text-xs text-white focus:outline-none focus:border-amber-500"
              >
                {BGM_THEMES.map((theme) => (
                  <option key={theme.id} value={theme.id}>
                    {theme.name} — {theme.desc}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-gray-400 text-[10px]">
                  <span>BGM Volume</span>
                  <span className="font-bold text-white">{Math.round(settings.bgmVolume * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0.0"
                  max="0.8"
                  step="0.05"
                  value={settings.bgmVolume}
                  onChange={(e) => onUpdateSettings({ ...settings, bgmVolume: parseFloat(e.target.value) })}
                  className="accent-amber-500 cursor-pointer"
                />
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-gray-400 text-[10px]">
                  <span>SFX Volume</span>
                  <span className="font-bold text-white">{Math.round(settings.sfxVolume * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0.0"
                  max="1.0"
                  step="0.05"
                  value={settings.sfxVolume}
                  onChange={(e) => onUpdateSettings({ ...settings, sfxVolume: parseFloat(e.target.value) })}
                  className="accent-amber-500 cursor-pointer"
                />
              </div>
            </div>
          </div>

          {/* Section 3: Visual Presentation (16:9 Canvas) */}
          <div className="flex flex-col gap-3 pt-3 border-t border-gray-800">
            <div className="flex items-center gap-2 text-[11px] font-extrabold text-amber-400 uppercase tracking-wider">
              <Film className="w-3.5 h-3.5" />
              Visual Styling & Ken Burns
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-gray-400 text-[10px]">
                  <span>Background Blur</span>
                  <span className="font-bold text-white">{settings.backgroundBlur}px</span>
                </div>
                <input
                  type="range"
                  min="10"
                  max="60"
                  step="2"
                  value={settings.backgroundBlur}
                  onChange={(e) => onUpdateSettings({ ...settings, backgroundBlur: parseInt(e.target.value) })}
                  className="accent-amber-500 cursor-pointer"
                />
              </div>

              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-gray-400 text-[10px]">
                  <span>Dark Overlay</span>
                  <span className="font-bold text-white">{Math.round(settings.darkOverlayOpacity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min="0.1"
                  max="0.75"
                  step="0.05"
                  value={settings.darkOverlayOpacity}
                  onChange={(e) => onUpdateSettings({ ...settings, darkOverlayOpacity: parseFloat(e.target.value) })}
                  className="accent-amber-500 cursor-pointer"
                />
              </div>
            </div>

            {/* Subtitles & Watermark Toggles */}
            <div className="flex flex-col gap-2 pt-2">
              <div className="flex items-center justify-between p-2 rounded-lg bg-gray-900 border border-gray-800">
                <div className="flex flex-col">
                  <span className="font-bold text-white text-xs">Viral Subtitles</span>
                  <span className="text-[10px] text-gray-400">Word-by-word highlighted captions</span>
                </div>
                <input
                  type="checkbox"
                  checked={settings.subtitlesEnabled}
                  onChange={(e) => onUpdateSettings({ ...settings, subtitlesEnabled: e.target.checked })}
                  className="accent-amber-500 w-4 h-4 cursor-pointer"
                />
              </div>

              <div className="flex items-center justify-between p-2 rounded-lg bg-gray-900 border border-gray-800">
                <div className="flex flex-col">
                  <span className="font-bold text-white text-xs">Channel Watermark</span>
                  <span className="text-[10px] text-gray-400">Branded text watermark in top corner</span>
                </div>
                <input
                  type="checkbox"
                  checked={settings.watermarkEnabled}
                  onChange={(e) => onUpdateSettings({ ...settings, watermarkEnabled: e.target.checked })}
                  className="accent-amber-500 w-4 h-4 cursor-pointer"
                />
              </div>

              <div className="flex items-center justify-between p-2 rounded-lg bg-gray-900 border border-gray-800">
                <div className="flex flex-col">
                  <span className="font-bold text-white text-xs">Auto-upgrade transitions</span>
                  <span className="text-[10px] text-gray-400">
                    On import/export, replace legacy auto / cross-fade / whip-zoom with smart varied moves.
                    Manual picks are kept. Off by default — enabling starts a new render hash.
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={!!settings.autoUpgradeTransitions}
                  onChange={(e) =>
                    onUpdateSettings({ ...settings, autoUpgradeTransitions: e.target.checked })
                  }
                  className="accent-amber-500 w-4 h-4 cursor-pointer"
                />
              </div>

              {settings.watermarkEnabled && (
                <div className="flex flex-col gap-1 mt-1">
                  <label className="text-[10px] text-gray-400">Watermark Text</label>
                  <input
                    type="text"
                    value={settings.watermarkText}
                    onChange={(e) => onUpdateSettings({ ...settings, watermarkText: e.target.value })}
                    className="bg-gray-900 border border-gray-700 rounded px-2.5 py-1 text-xs text-white"
                  />
                </div>
              )}
            </div>
          </div>

          {/* Section 4: YouTube Automation & Auto-Upload */}
          <div className="flex flex-col gap-3 pt-3 border-t border-gray-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-[11px] font-extrabold text-red-400 uppercase tracking-wider">
                <Youtube className="w-3.5 h-3.5 text-red-500" />
                <span>YouTube Automation Pipeline</span>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-gray-800 text-gray-400">
                Default: OFF
              </span>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between p-2 rounded-lg bg-gray-900 border border-gray-800">
                <div className="flex flex-col">
                  <span className="font-bold text-white text-xs flex items-center gap-1.5">
                    <Zap className="w-3 h-3 text-amber-400" />
                    Auto-Upload to YouTube
                  </span>
                  <span className="text-[10px] text-gray-400">Publish immediately after 1080p render</span>
                </div>
                <input
                  type="checkbox"
                  checked={settings.automation?.autoUploadEnabled ?? false}
                  onChange={(e) => onUpdateSettings({
                    ...settings,
                    automation: {
                      autoUploadEnabled: e.target.checked,
                      autoGenerateThumbnail: settings.automation?.autoGenerateThumbnail ?? false,
                      autoPublishPrivacy: settings.automation?.autoPublishPrivacy ?? 'unlisted',
                      autoSelectBestTitle: settings.automation?.autoSelectBestTitle ?? false
                    }
                  })}
                  className="accent-red-500 w-4 h-4 cursor-pointer"
                />
              </div>

              <div className="flex items-center justify-between p-2 rounded-lg bg-gray-900 border border-gray-800">
                <div className="flex flex-col">
                  <span className="font-bold text-white text-xs">Auto-Generate Viral Thumbnail</span>
                  <span className="text-[10px] text-gray-400">Create 1280x720 thumbnail with top panel</span>
                </div>
                <input
                  type="checkbox"
                  checked={settings.automation?.autoGenerateThumbnail ?? false}
                  onChange={(e) => onUpdateSettings({
                    ...settings,
                    automation: {
                      autoUploadEnabled: settings.automation?.autoUploadEnabled ?? false,
                      autoGenerateThumbnail: e.target.checked,
                      autoPublishPrivacy: settings.automation?.autoPublishPrivacy ?? 'unlisted',
                      autoSelectBestTitle: settings.automation?.autoSelectBestTitle ?? false
                    }
                  })}
                  className="accent-amber-500 w-4 h-4 cursor-pointer"
                />
              </div>

              <div className="flex items-center justify-between p-2 rounded-lg bg-gray-900 border border-gray-800">
                <div className="flex flex-col">
                  <span className="font-bold text-white text-xs">Default Privacy Status</span>
                  <span className="text-[10px] text-gray-400">Review before public launch</span>
                </div>
                <select
                  value={settings.automation?.autoPublishPrivacy ?? 'unlisted'}
                  onChange={(e) => onUpdateSettings({
                    ...settings,
                    automation: {
                      autoUploadEnabled: settings.automation?.autoUploadEnabled ?? false,
                      autoGenerateThumbnail: settings.automation?.autoGenerateThumbnail ?? false,
                      autoPublishPrivacy: e.target.value as any,
                      autoSelectBestTitle: settings.automation?.autoSelectBestTitle ?? false
                    }
                  })}
                  className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-white"
                >
                  <option value="unlisted">Unlisted (Recommended)</option>
                  <option value="private">Private</option>
                  <option value="public">Public</option>
                </select>
              </div>
            </div>
          </div>

          {/* Section 5: Cloud AI API Keys */}
          {aiProvider === 'cloud' && (
            <div className="flex flex-col gap-3 pt-3 border-t border-gray-800">
              <div className="flex items-center gap-2 text-[11px] font-extrabold text-amber-400 uppercase tracking-wider">
                <ShieldCheck className="w-3.5 h-3.5" />
                Cloud AI API Keys & Failover
              </div>

              {/* AI Provider Health Status */}
              <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gray-900/50 border border-gray-800 mb-2">
                {aiProviderStatus.checking ? (
                  <div className="flex items-center gap-1.5">
                    <div className="w-1.5 h-1.5 bg-amber-400 rounded-full animate-pulse"></div>
                    <span className="text-[10px] text-gray-400">Checking providers...</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <div className="flex items-center gap-0.5">
                      <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.gemini ? 'bg-emerald-400' : 'bg-gray-600'}`}></span>
                      <span className="text-[10px] text-gray-400">Gemini</span>
                    </div>
                    <div className="flex items-center gap-0.5">
                      <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.nvidia ? 'bg-blue-400' : 'bg-gray-600'}`}></span>
                      <span className="text-[10px] text-gray-400">NVIDIA</span>
                    </div>
                    <div className="flex items-center gap-0.5">
                      <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.openrouter ? 'bg-purple-400' : 'bg-gray-600'}`}></span>
                      <span className="text-[10px] text-gray-400">OpenRouter</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold text-gray-400 flex items-center gap-1">
                  <Key className="w-3 h-3 text-blue-400" />
                  Google Gemini API Key
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="password"
                    value={geminiKeyInput}
                    onChange={(e) => setGeminiKeyInput(e.target.value)}
                    placeholder="AIzaSy... or AQ.Ab8..."
                    className="flex-1 bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-blue-500"
                  />
                  <button
                    onClick={handleSaveGeminiKey}
                    className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-blue-400 font-bold text-xs flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    {isSavedGeminiKey ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : 'Save'}
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold text-gray-400 flex items-center gap-1">
                  <Key className="w-3 h-3 text-amber-400" />
                  OpenRouter API Key (Free model access)
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="password"
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    placeholder="sk-or-v1-..."
                    className="flex-1 bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
                  />
                  <button
                    onClick={handleSaveKey}
                    className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-amber-400 font-bold text-xs flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    {isSavedKey ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : 'Save'}
                  </button>
                </div>
                <p className="text-[10px] leading-relaxed text-gray-500">
                  Free model requests share an account quota: OpenRouter currently documents 50 requests per day and 20 per minute. Extra keys on the same account do not reset that quota; limits are not hourly. Current defaults use fast Nemotron 3.5 Lightning for writing, Gemma 4 31B for planning, and multimodal Nemotron for panel reading. When quota runs out, generation pauses rather than switching to a potentially paid provider.
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-[10px] font-bold text-gray-400 flex items-center gap-1">
                  <Key className="w-3 h-3 text-emerald-400" />
                  NVIDIA API Key (Free High-Speed Failover)
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="password"
                    value={nvidiaKeyInput}
                    onChange={(e) => setNvidiaKeyInput(e.target.value)}
                    placeholder="nvapi-..."
                    className="flex-1 bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-emerald-500"
                  />
                  <button
                    onClick={handleSaveNvidiaKey}
                    className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-emerald-400 font-bold text-xs flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    {isSavedNvidiaKey ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          )}

        </div>

      </div>
    </div>
  );
};
