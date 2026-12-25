import React from 'react';
import { 
  Link, 
  Layers, 
  Scissors, 
  FileText, 
  Youtube, 
  Check, 
  ChevronRight,
  Settings,
  FolderDown,
  FolderUp,
  Plus
} from 'lucide-react';
import { RecapProject } from '../types/recap';

export type AppStep = 1 | 2 | 3 | 4 | 5;

interface NavigationStepperProps {
  currentStep: AppStep;
  onSelectStep: (step: AppStep) => void;
  maxAccessibleStep: AppStep;
  project: RecapProject;
  onOpenSettings: () => void;
  onNewProject: () => void;
  onExportProject: () => void;
  onImportProject: (file: File) => void;
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}

const STEPS = [
  { step: 1, label: 'Upload Link', desc: 'Import Manga/Manhwa', icon: Link },
  { step: 2, label: 'Select Chapters', desc: 'Batch Queue', icon: Layers },
  { step: 3, label: 'Slice & Edit', desc: 'Gutters & Panels', icon: Scissors },
  { step: 4, label: 'Script & Voice', desc: 'AI Narration Studio', icon: FileText },
  { step: 5, label: 'YouTube & Export', desc: 'Thumbnail & 1080p', icon: Youtube },
];

export const NavigationStepper: React.FC<NavigationStepperProps> = ({
  currentStep,
  onSelectStep,
  maxAccessibleStep,
  project,
  onOpenSettings,
  onNewProject,
  onExportProject,
  onImportProject,
  aiProviderStatus = { gemini: false, nvidia: false, openrouter: false, checking: true }
}) => {
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  return (
    <div className="bg-[#0f1117] border-b border-gray-800/90 sticky top-0 z-40 px-4 py-2.5">
      <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-3">
        
        {/* Logo & Project Title */}
        <div className="flex items-center gap-3 w-full md:w-auto justify-between md:justify-start">
          <div className="flex items-center gap-2.5 cursor-pointer" onClick={() => onSelectStep(1)}>
            <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-amber-500 to-red-600 flex items-center justify-center shadow-lg shadow-red-950/50">
              <Youtube className="w-4 h-4 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-extrabold text-sm tracking-tight text-white">RECAP STUDIO</span>
                <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 uppercase">
                  v3.0
                </span>
              </div>
              <p className="text-[11px] text-gray-400 font-medium truncate max-w-[160px]">
                {project.seriesTitle ? project.seriesTitle : 'New Project'}
              </p>
            </div>
          </div>

          {/* Quick Actions (Settings & New) on Mobile */}
          <div className="flex md:hidden items-center gap-1.5">
            <button
              onClick={onOpenSettings}
              className="p-1.5 rounded-lg bg-gray-800 text-gray-300 hover:text-white"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 5-Step Workflow Stepper */}
        <nav className="flex items-center gap-1 sm:gap-2 overflow-x-auto max-w-full py-1 scrollbar-none">
          {STEPS.map((s, idx) => {
            const Icon = s.icon;
            const isCurrent = currentStep === s.step;
            const isCompleted = currentStep > s.step;
            const isClickable = s.step <= maxAccessibleStep;

            return (
              <React.Fragment key={s.step}>
                <button
                  type="button"
                  disabled={!isClickable}
                  onClick={() => onSelectStep(s.step as AppStep)}
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all whitespace-nowrap cursor-pointer ${
                    isCurrent
                      ? 'bg-amber-500 text-black shadow-md shadow-amber-500/20 font-bold'
                      : isCompleted
                      ? 'bg-gray-900 text-gray-200 border border-gray-800 hover:border-gray-700'
                      : isClickable
                      ? 'bg-gray-900/60 text-gray-400 hover:text-gray-200'
                      : 'opacity-40 text-gray-500 cursor-not-allowed'
                  }`}
                >
                  <div className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] font-bold ${
                    isCurrent ? 'bg-black text-amber-400' : isCompleted ? 'bg-amber-500/20 text-amber-400' : 'bg-gray-800 text-gray-400'
                  }`}>
                    {isCompleted ? <Check className="w-2.5 h-2.5" /> : s.step}
                  </div>
                  
                  <span className="hidden sm:inline">{s.label}</span>
                </button>

                {idx < STEPS.length - 1 && (
                  <ChevronRight className="w-3 h-3 text-gray-600 shrink-0 hidden sm:block" />
                )}
              </React.Fragment>
            );
          })}
        </nav>

        {/* AI Provider Status Indicators */}
        <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gray-900/50 border border-gray-800">
          {aiProviderStatus.checking ? (
            <div className="flex items-center gap-1.5">
              <div className="w-2 h-2 bg-amber-400 rounded-full animate-pulse"></div>
              <span className="text-[10px] text-gray-400">Checking AI providers...</span>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-0.5">
                <span className={`w-2 h-2 rounded-full ${aiProviderStatus.gemini ? 'bg-emerald-400' : 'bg-gray-600'}`}></span>
                <span className="text-[10px] text-gray-400">Gemini</span>
              </div>
              <div className="flex items-center gap-0.5">
                <span className={`w-2 h-2 rounded-full ${aiProviderStatus.nvidia ? 'bg-blue-400' : 'bg-gray-600'}`}></span>
                <span className="text-[10px] text-gray-400">NVIDIA</span>
              </div>
              <div className="flex items-center gap-0.5">
                <span className={`w-2 h-2 rounded-full ${aiProviderStatus.openrouter ? 'bg-purple-400' : 'bg-gray-600'}`}></span>
                <span className="text-[10px] text-gray-400">OpenRouter</span>
              </div>
            </div>
          )}
        </div>

        {/* Project Utilities (New, Save, Export, Settings) */}
        <div className="hidden md:flex items-center gap-1.5">
          <input
            type="file"
            ref={fileInputRef}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onImportProject(file);
            }}
            accept=".json"
            className="hidden"
          />

          <button
            onClick={onNewProject}
            title="Start New Project"
            className="px-2 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 hover:text-white text-xs font-semibold flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-amber-400" />
            New
          </button>

          <button
            onClick={onExportProject}
            title="Export Project Backup"
            className="p-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-400 hover:text-white transition-colors cursor-pointer"
          >
            <FolderDown className="w-4 h-4" />
          </button>

          <button
            onClick={() => fileInputRef.current?.click()}
            title="Import Project Backup"
            className="p-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-400 hover:text-white transition-colors cursor-pointer"
          >
            <FolderUp className="w-4 h-4" />
          </button>

          <button
            onClick={onOpenSettings}
            title="AI Engine & Settings"
            className={`px-2 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1.5 transition-colors cursor-pointer ml-1 ${
              project.settings.aiProvider === 'local'
                ? 'bg-emerald-950/80 border-emerald-700/80 text-emerald-300 hover:bg-emerald-900'
                : 'bg-blue-950/80 border-blue-700/80 text-blue-300 hover:bg-blue-900'
            }`}
          >
            <Settings className="w-3.5 h-3.5 text-amber-400" />
            <span>{project.settings.aiProvider === 'local' ? '⚡ Local AI' : '☁️ Cloud AI'}</span>
          </button>
        </div>

      </div>
    </div>
  );
};
