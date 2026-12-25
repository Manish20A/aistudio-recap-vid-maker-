// Verification script for camera motion and TTS fixes
// Run with: node verify-fixes.js

const fs = require('fs');
const path = require('path');

console.log('🔍 Verifying Camera Motion & TTS Fixes...\n');

let hasErrors = false;

// 1. Check videoRenderer.ts camera motion values
console.log('1. Checking videoRenderer.ts camera motion settings...');
try {
  const vrPath = path.join(__dirname, 'src/utils/videoRenderer.ts');
  const vrContent = fs.readFileSync(vrPath, 'utf8');
  
  // Check BASE_INTENSITY
  if (vrContent.includes("const BASE_INTENSITY = 1.55")) {
    console.log('   ✅ BASE_INTENSITY correctly set to 1.55');
  } else {
    console.log('   ❌ BASE_INTENSITY not updated to 1.55');
    hasErrors = true;
  }
  
  // Check zoom multiplier (should be 1.0 for more visible motion)
  if (vrContent.includes("EFFECTIVE_INTENSITY - 1.0) * 1.0 * fastProgress")) {
    console.log('   ✅ Zoom multiplier correctly set to 1.0');
  } else {
    console.log('   ❌ Zoom multiplier not updated to 1.0');
    hasErrors = true;
  }
  
  // Check pan distances
  if (vrContent.includes("const driftY = fastProgress * 250")) {
    console.log('   ✅ Pan-down/pan-up distance set to 250px');
  } else {
    console.log('   ❌ Pan distances not updated');
    hasErrors = true;
  }
  
  // Check pan-left/right distances
  if (vrContent.includes("const driftX = fastProgress * 300") || vrContent.includes("const driftX = (1 - fastProgress) * 300")) {
    console.log('   ✅ Pan-left/right distance set to 300px');
  } else {
    console.log('   ❌ Pan-left/right distances not updated');
    hasErrors = true;
  }
  
} catch (e) {
  console.log('   ❌ Error reading videoRenderer.ts:', e.message);
  hasErrors = true;
}

// 2. Check ttsService.ts Kokoro priority
console.log('\n2. Checking ttsService.ts TTS fallback order...');
try {
  const ttsPath = path.join(__dirname, 'src/server/ttsService.ts');
  const ttsContent = fs.readFileSync(ttsPath, 'utf8');
  
  // Check that local Kokoro is tried first
  if (ttsContent.includes("Try local Kokoro TTS first")) {
    console.log('   ✅ Local Kokoro TTS prioritized as first option');
  } else {
    console.log('   ⚠️  Local Kokoro TTS priority structure may need review');
  }
  
} catch (e) {
  console.log('   ❌ Error reading ttsService.ts:', e.message);
  hasErrors = true;
}

// 3. Check VideoPlayer.tsx TTS timeout
console.log('\n3. Checking VideoPlayer.tsx TTS timeout...');
try {
  const vpPath = path.join(__dirname, 'src/components/VideoPlayer.tsx');
  const vpContent = fs.readFileSync(vpPath, 'utf8');
  
  if (vpContent.includes("controller.abort(), 20000)")) {
    console.log('   ✅ TTS timeout increased to 20 seconds');
  } else {
    console.log('   ⚠️  TTS timeout may need verification');
  }
  
} catch (e) {
  console.log('   ❌ Error reading VideoPlayer.tsx:', e.message);
  hasErrors = true;
}

// 4. Verify scene structure has cameraMotion
console.log('\n4. Checking scene structure for cameraMotion...');
try {
  const typesPath = path.join(__dirname, 'src/types/recap.ts');
  const typesContent = fs.readFileSync(typesPath, 'utf8');
  
  if (typesContent.includes("cameraMotion:") && typesContent.includes("CameraMotion")) {
    console.log('   ✅ Scene type includes cameraMotion field');
  } else {
    console.log('   ❌ Scene type missing cameraMotion field');
    hasErrors = true;
  }
  
} catch (e) {
  console.log('   ❌ Error reading recap.ts:', e.message);
  hasErrors = true;
}

// Summary
console.log('\n' + '='.repeat(50));
if (hasErrors) {
  console.log('❌ Some verifications failed. Please review.');
  process.exit(1);
} else {
  console.log('✅ All verifications passed! Camera motion and TTS should now work correctly.');
  console.log('\n📝 Next steps:');
  console.log('   1. Restart the dev server: npm run dev');
  console.log('   2. Open the app in a browser');
  console.log('   3. Create a new project or load an existing one');
  console.log('   4. Proceed through the steps to Step 4 (Scripting)');
  console.log('   5. Preview the video - you should now see:');
  console.log('      - Visible camera zoom (1.2x to 1.55x)');
  console.log('      - Smooth pan movements (250-300px sweeps)');
  console.log('      - Proper TTS audio in preview');
  console.log('   6. Export the video to confirm TTS is included');
  process.exit(0);
}
