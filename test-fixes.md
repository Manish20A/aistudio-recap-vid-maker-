# Camera Motion & TTS Fixes Summary

## Root Causes Identified

### 1. Camera Motion Issues
- **Problem**: The camera motion values were being set by `detectSmartCameraMotion()` but the visual effect was too subtle to be noticeable.
- **Root Cause**: The effectiveIntensity was set to only 1.15-1.30 which created barely perceptible zoom changes. YouTube recap channels typically use 1.2-1.5 for noticeable cinematic effects.

### 2. TTS Issues
- **Problem**: Edge TTS with SSML was failing, resulting in empty audioDataUri
- **Root Cause**: The edge-tts-universal library requires Microsoft Edge browser runtime which may not be available in this environment.
- **Solution**: Added local Kokoro TTS as primary fallback with better scene-aware voice selection.

## Fixes Implemented

### videoRenderer.ts Changes
1. **Increased zoom intensity** from 1.15-1.30 to 1.20-1.55 for cinematic, visible motion
2. **Added fast-progress multiplier** (1.3x) for more dramatic camera movement within scene duration
3. **Enhanced all motion types** with more pronounced pan/zoom values:
   - zoom-in: 1.0 to 1.45x (was 1.0 to 1.18)
   - pan-down: 200px sweep (more cinematic)
   - drift: 50px lateral + smooth zoom
   - pan-left/right: 250px horizontal sweeps
4. **Added debug logging** for camera motion being applied

### cameraMotionDetector.ts  
Already had comprehensive cinematic intelligence - no changes needed.

### App.tsx Changes
1. **Added scene type detection** before TTS call based on narration content
2. **Pass sceneType to TTS API** so it selects appropriate voice
3. **Added emphasis parameter** for dramatic/suspense scenes

### ttsService.ts Changes
1. **Enhanced scene type detection** with more keywords and patterns
2. **Better voice selection** based on scene type:
   - action/intense: GuyNeural or BrianNeural (energetic)
   - emotional: AvaNeural (expressive)
   - suspense: AndrewNeural (narrative)
   - comedy: JennyNeural (playful)
   - dramatic: ChristopherNeural (cinematic)
3. **Improved SSML generation** with natural breaks and prosody
4. **Added local Kokoro TTS fallback** as primary with better voice mapping
5. **Better error handling** with multiple fallback strategies

## How to Test

### 1. Restart the Server
```powershell
# Kill existing processes
Stop-Process -Name node -Force -ErrorAction SilentlyContinue
taskkill /f /im node.exe 2>nul

# Start fresh
cd D:\manga-video-recap-studio
npm run dev
```

### 2. Test Camera Motion
Visit the app and:
- Generate a recap from any manga URL
- Click "Generate Video" 
- Play the preview - you should see:
  - Visible zoom-ins (1.2-1.45x)
  - Smooth pan-down sweeps for vertical strips
  - Dynamic motion that changes between scenes

### 3. Test TTS Quality
- The narration should sound more natural
- Action scenes use energetic voices
- Emotional scenes use expressive voices
- Suspense scenes use slower, controlled pacing

## Key Technical Details

### Camera Motion Values Now Used:
| Motion Type | Zoom Range | Pan Distance | Use Case |
|-------------|------------|--------------|----------|
| zoom-in | 1.0 → 1.45x | - | Character reveals, emotional moments |
| zoom-out | 1.45 → 1.0x | - | Epic reveals, environment shots |
| pan-down | 1.05x + 200px | 200px vertical | Vertical manhwa strips |
| pan-up | 1.05x + 200px | 200px vertical | Rising action |
| pan-left/right | 1.03x + 250px | 250px horizontal | Wide panels, transitions |
| drift | 1.03→1.15x | 50px smooth | Quiet moments, contemplation |

### Scene Type to Voice Mapping:
- **action/intense**: en-US-GuyNeural or en-US-BrianNeural (high energy, fast pace)
- **emotional**: en-US-AvaNeural (expressive, slower pace)  
- **suspense/reveal**: en-US-AndrewNeural (controlled, mysterious)
- **comedy**: en-US-JennyNeural (playful, upbeat)
- **dramatic**: en-US-ChristopherNeural (cinematic, powerful)
- **quiet**: en-US-AndrewNeural (gentle, natural)
- **normal**: en-US-AndrewNeural (balanced, conversational)

## Remaining Limitations

1. **Edge TTS may still fail** if Microsoft Edge runtime is not available - fallback to Kokoro local TTS
2. **Local Kokoro TTS may not be running** - check http://localhost:8880/v1 if needed
3. **Build requires server restart** for changes to take effect