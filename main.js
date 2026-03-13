import * as THREE from 'three';
import { ARButton } from 'three/addons/webxr/ARButton.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// --- Global State ---
let camera, scene, renderer;
let hitTestSource = null;
let hitTestSourceRequested = false;
let reticle;
let flowers = [];
let particles = []; // Array for placement feedback particles

// Interaction & Selection State
let currentSelectedObject = null;
let isDragging = false;
let previousTouchPos = { x: 0, y: 0 };
let initialPinchDistance = 0;
let initialScale = 1;

// UI Elements
const ui = {
    startScreen: document.getElementById('start-screen'),
    loadingContainer: document.getElementById('loading-container'),
    arButtonContainer: document.getElementById('ar-button-container'),
    launchIosBtn: document.getElementById('launch-ios-btn'),
    arWarning: document.getElementById('ar-warning'),
    statusBar: document.getElementById('status-bar'),
    statusText: document.getElementById('status-text'),
    pulseDot: document.querySelector('.pulse-dot'),
    trackingPrompt: document.getElementById('tracking-prompt'),
    trackingPromptText: document.getElementById('tracking-prompt-text'),
    instructions: document.getElementById('ar-instructions'),
    controls: document.getElementById('controls'),
    introScreen: document.getElementById('intro-screen'),
    enterBtn: document.getElementById('enter-app-btn')
};

handleIntro();
init();

function handleIntro() {
    setTimeout(() => {
        ui.introScreen.classList.add('loaded');
    }, 3000);

    ui.enterBtn.addEventListener('click', () => {
        ui.introScreen.classList.add('fade-out');
        if (navigator.vibrate) navigator.vibrate(50);
    });
}

async function init() {
    // 1. Scene Setup
    scene = new THREE.Scene();

    camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, 20);

    const light = new THREE.HemisphereLight(0xffffff, 0xbbbbff, 2);
    light.position.set(0.5, 1, 0.25);
    scene.add(light);

    // 2. Renderer Setup
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.xr.enabled = true;
    
    // WebGL canvas is added to DOM, but we use ARButton to enter WebXR
    document.body.appendChild(renderer.domElement);

    // 3. Check WebXR AR Support (Variant Launch flow)
    // Wait for Variant SDK to initialize
    window.addEventListener('vlaunch-initialized', (event) => {
        ui.loadingContainer.style.display = 'none';
        
        const { launchRequired, webXRStatus } = event.detail;

        if (webXRStatus === 'supported') {
            // Android / Native WebXR path
            ui.arButtonContainer.classList.remove('hidden');
            setupNativeAR();
        } else if (webXRStatus === 'launch-required' || launchRequired) {
            // iOS / Variant Launch path
            ui.launchIosBtn.classList.remove('hidden');
            
            ui.launchIosBtn.addEventListener('click', () => {
                // Generate Launch URL and redirect to App Clip
                const launchUrl = VLaunch.getLaunchUrl(window.location.href);
                window.location.href = launchUrl;
            });
        } else {
            // Desktop or totally unsupported path
            showARUnavailable();
        }
    });

    // Fallback if SDK fails to load entirely
    setTimeout(() => {
        if (ui.loadingContainer.style.display !== 'none' && !window.VLaunch) {
            showARUnavailable();
        }
    }, 5000);

    // 4. Setup Reticle (Targeting Ring)
    setupReticle();

    // 5. Handle Resize
    window.addEventListener('resize', onWindowResize);
}

function setupNativeAR() {
    // Create ARButton with features needed for both Android and Variant Viewer
    // Added 'local' requirement per Variant docs
    const arButton = ARButton.createButton(renderer, {
        requiredFeatures: ['local', 'hit-test'],
        optionalFeatures: ['dom-overlay'],
        domOverlay: { root: document.getElementById('overlay') }
    });
    
    // The button automatically handles session start/end
    ui.arButtonContainer.appendChild(arButton);

    // Setup interactive events
    const controller = renderer.xr.getController(0);
    controller.addEventListener('select', onSelect);
    scene.add(controller);

    // Setup Session events for UI changes
    renderer.xr.addEventListener('sessionstart', onSessionStart);
    renderer.xr.addEventListener('sessionend', onSessionEnd);

    // Setup Tracking Quality Listener (Variant SDK feature)
    document.addEventListener('vlaunch-ar-tracking', handleTrackingQuality);

    // Start render loop
    renderer.setAnimationLoop(animate);
    
    setupUIControls();
    setupGestures();
}

function showARUnavailable() {
    ui.loadingContainer.style.display = 'none';
    ui.arWarning.style.display = 'block';
}

function setupReticle() {
    // Instead of loading an external GLTF reticle and risking network issues/delays,
    // we generate a clean procedural reticle (a simple ring)
    const geometry = new THREE.RingGeometry(0.15, 0.2, 32).rotateX(-Math.PI / 2);
    const material = new THREE.MeshBasicMaterial({ color: 0xffffff });
    
    reticle = new THREE.Mesh(geometry, material);
    
    // Ensure the reticle draws "on top" of things lightly
    reticle.matrixAutoUpdate = false;
    reticle.visible = false;
    
    scene.add(reticle);
}

// --- Interaction Logic ---

function onSelect() {
    // Only place object if reticle is visible (tracking a surface)
    if (reticle.visible) {
        // Hide instructions once user successfully places something
        if (!ui.instructions.classList.contains('hidden')) {
            ui.instructions.classList.add('hidden');
        }

        placeObject(currentShape, reticle.matrix);
        
        // Haptic feedback if available (Android supports this)
        if (navigator.vibrate) navigator.vibrate(20);
    }
}

function selectObject(object) {
    // Clear previous highlight
    if (currentSelectedObject && currentSelectedObject !== object) {
        currentSelectedObject.traverse((child) => {
            if (child.isMesh && child.material.emissive) {
                child.material.emissive.setHex(0x000000);
            }
        });
    }

    currentSelectedObject = object;

    // Add highlight
    if (object) {
        object.traverse((child) => {
            if (child.isMesh && child.material.emissive) {
                child.material.emissive.setHex(0x222222);
            }
        });
    }
}

function setupGestures() {
    const domElement = renderer.domElement;

    domElement.addEventListener('touchstart', (e) => {
        const touch = e.touches[0];
        const mouse = new THREE.Vector2(
            (touch.pageX / window.innerWidth) * 2 - 1,
            -(touch.pageY / window.innerHeight) * 2 + 1
        );

        const raycaster = new THREE.Raycaster();
        raycaster.setFromCamera(mouse, camera);

        // Raycast against the pivot groups or models
        // We need to flatten the flowers list to check meshes
        const meshes = [];
        flowers.forEach(f => f.traverse(c => { if (c.isMesh) meshes.push(c); }));
        
        const intersects = raycaster.intersectObjects(meshes);

        if (intersects.length > 0) {
            // Find the pivot group (parent) of the hit mesh
            let target = intersects[0].object;
            while (target.parent && !flowers.includes(target)) {
                target = target.parent;
            }
            selectObject(target);
        }

        if (e.touches.length === 1) {
            isDragging = false;
            previousTouchPos = { x: touch.pageX, y: touch.pageY };
        } else if (e.touches.length === 2 && currentSelectedObject) {
            const dx = e.touches[0].pageX - e.touches[1].pageX;
            const dy = e.touches[0].pageY - e.touches[1].pageY;
            initialPinchDistance = Math.sqrt(dx * dx + dy * dy);
            initialScale = currentSelectedObject.scale.x;
        }
    });

    domElement.addEventListener('touchmove', (e) => {
        if (!currentSelectedObject) return;

        if (e.touches.length === 1) {
            isDragging = true;
            const deltaX = e.touches[0].pageX - previousTouchPos.x;
            const deltaY = e.touches[0].pageY - previousTouchPos.y;

            currentSelectedObject.rotation.y += deltaX * 0.01;
            
            previousTouchPos = { x: e.touches[0].pageX, y: e.touches[0].pageY };
        } else if (e.touches.length === 2) {
            const dx = e.touches[0].pageX - e.touches[1].pageX;
            const dy = e.touches[0].pageY - e.touches[1].pageY;
            const distance = Math.sqrt(dx * dx + dy * dy);

            const scaleFactor = distance / initialPinchDistance;
            let newScale = initialScale * scaleFactor;

            // Clamping scale
            newScale = Math.max(0.1, Math.min(newScale, 4.0));
            currentSelectedObject.scale.set(newScale, newScale, newScale);
        }
    });

    domElement.addEventListener('touchend', () => {
        isDragging = false;
    });
}

const gltfLoader = new GLTFLoader();

    // Map of high-quality GLB models from a fast public CDN (GitHub raw for Three.js examples)
    const MODEL_URLS = {
        'sunflower': 'https://raw.githubusercontent.com/mrdoob/three.js/master/examples/models/gltf/Flower/Flower.glb',
        'crystal': 'https://raw.githubusercontent.com/mrdoob/three.js/master/examples/models/gltf/Flamingo.glb', // Elegant bird as stand-in for complex crystal
        'cube': 'https://raw.githubusercontent.com/mrdoob/three.js/master/examples/models/gltf/DamagedHelmet/glTF/DamagedHelmet.gltf' // High-detail asset
    };

    function placeObject(type, matrix) {
        const url = MODEL_URLS[type];
        if (!url) return;
        
        // Show loading state on status bar
        updateStatus(`Loading ${type} asset...`, 'scanning');

        gltfLoader.load(
            url,
            (gltf) => {
                const model = gltf.scene;

                // Normalize scale across wildly different model sizes
                const box = new THREE.Box3().setFromObject(model);
                const size = box.getSize(new THREE.Vector3()).length();
                const center = box.getCenter(new THREE.Vector3());

                // Center the pivot point
                model.position.x += (model.position.x - center.x);
                model.position.y += (model.position.y - center.y);
                model.position.z += (model.position.z - center.z);
                
                // Target size constraint (around 20cm in AR)
                const targetSize = 0.2;
                const scale = targetSize / size;
                model.scale.set(scale, scale, scale);

                // Specific adjustments per model
                if (type === 'sunflower') {
                    // Standard ground placement
                    model.position.y += 0.05; 
                } else if (type === 'crystal') {
                    // Floating flamingo adjustment
                    model.scale.set(scale * 0.5, scale * 0.5, scale * 0.5);
                    model.position.y += 0.15; 
                } else if (type === 'cube') {
                    // Helmet needs rotation fix
                    model.rotation.y = Math.PI; 
                    model.position.y += 0.1;
                    
                    // Add subtle glow
                    model.traverse((child) => {
                        if (child.isMesh) {
                            child.material.emissive = new THREE.Color(0x112233);
                        }
                    });
                }

                // Create a parent pivot group to apply the placement matrix cleanly
                const pivot = new THREE.Group();
                pivot.add(model);
                
                // Set the world position based on reticle
                pivot.position.setFromMatrixPosition(matrix);
                
                // Slight random rotation for variety on Y axis
                pivot.rotation.y = Math.random() * Math.PI;
                
                // Add tag for animation loop targeting
                pivot.userData = { type: type, model: model };

                 scene.add(pivot);
                flowers.push(pivot);
                selectObject(pivot); // Automatically select newly placed object
                
                // Add feedback particles
                const color = document.querySelector(`#btn-${type}`).getAttribute('data-color') || '#ffffff';
                createParticles(pivot.position, new THREE.Color(color));

                updateStatus("Asset placed.", "ready");
                setTimeout(() => updateStatus("Scanning for surfaces...", "scanning"), 2000);
            },
            undefined, // Progress callback
            (error) => {
                console.error(`Error loading GLTF for ${type}:`, error);
                updateStatus("Failed to load asset. Check network.", "error");
            }
        );
    }

function createParticles(position, color) {
    const particleCount = 20;
    const geometry = new THREE.SphereGeometry(0.01, 8, 8);
    const material = new THREE.MeshBasicMaterial({ color: color, transparent: true });

    for (let i = 0; i < particleCount; i++) {
        const particle = new THREE.Mesh(geometry, material.clone());
        particle.position.copy(position);
        
        // Random velocity
        particle.userData.velocity = new THREE.Vector3(
            (Math.random() - 0.5) * 0.1,
            Math.random() * 0.15,
            (Math.random() - 0.5) * 0.1
        );
        particle.userData.life = 1.0;
        
        scene.add(particle);
        particles.push(particle);
    }
}

// --- Session Lifecycle ---

function onSessionStart() {
    ui.startScreen.style.display = 'none';
    
    // Show AR controls
    setTimeout(() => {
        ui.statusBar.classList.remove('hidden');
        ui.instructions.classList.remove('hidden');
        ui.controls.classList.remove('hidden');
        updateStatus("Scanning for surfaces...", "scanning");
    }, 500);

    // Reset state
    hitTestSourceRequested = false;
    hitTestSource = null;
}

function onSessionEnd() {
    // Reset all UI
    ui.startScreen.style.display = 'flex';
    ui.statusBar.classList.add('hidden');
    ui.instructions.classList.add('hidden');
    ui.controls.classList.add('hidden');
    ui.trackingPrompt.classList.add('hidden');
    
    reticle.visible = false;
}

// --- Tracking Quality (Variant Launch) ---

function handleTrackingQuality(event) {
    const state = event.detail.state;
    
    if (state === 'normal') {
        ui.trackingPrompt.classList.add('hidden');
    } else {
        ui.trackingPrompt.classList.remove('hidden');
        
        switch (state) {
            case 'limited-excessive-motion':
                ui.trackingPromptText.innerText = "Moving too fast. Slow down.";
                break;
            case 'limited-initializing':
                ui.trackingPromptText.innerText = "Initializing AR Tracking...";
                break;
            case 'limited-insufficient-features':
                ui.trackingPromptText.innerText = "Point at a textured flat surface.";
                break;
            case 'limited-relocalizing':
                ui.trackingPromptText.innerText = "Relocalizing... hold still.";
                break;
            case 'not-available':
                ui.trackingPromptText.innerText = "Tracking lost.";
                break;
        }
    }
}

// --- Render Loop & Hit Testing ---

function animate(timestamp, frame) {
    if (frame) {
        const referenceSpace = renderer.xr.getReferenceSpace();
        const session = renderer.xr.getSession();

        if (hitTestSourceRequested === false) {
            session.requestReferenceSpace('viewer').then((referenceSpace) => {
                session.requestHitTestSource({ space: referenceSpace }).then((source) => {
                    hitTestSource = source;
                });
            });

            // Cleanup when session ends
            session.addEventListener('end', () => {
                hitTestSourceRequested = false;
                hitTestSource = null;
            });

            hitTestSourceRequested = true;
        }

        if (hitTestSource) {
            const hitTestResults = frame.getHitTestResults(hitTestSource);

            if (hitTestResults.length > 0) {
                const hit = hitTestResults[0];
                const pose = hit.getPose(referenceSpace);

                reticle.visible = true;
                reticle.matrix.fromArray(pose.transform.matrix);
                
                updateStatus("Surface found. Tap to place.", "ready");
            } else {
                reticle.visible = false;
                updateStatus("Scanning for flat surfaces...", "scanning");
            }
        }
    }

    // Animating placed objects
    const time = timestamp * 0.001;
    flowers.forEach((pivot, index) => {
        // Gentle overall spinning
        pivot.rotation.y = time * 0.2 + index;
        
        const data = pivot.userData;
        if (data && data.model) {
            // Specific animation adjustments
            if (data.type === 'crystal') {
                // Bobbing the inner flamingo model
                data.model.position.y = 0.15 + Math.sin(time * 2 + index) * 0.05;
            } else if (data.type === 'cube') {
                // The damaged helmet can bob slightly too
                data.model.position.y = 0.1 + Math.sin(time * 1.5 + index) * 0.02;
            }
        }
    });

    // Update Particles
    for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.position.add(p.userData.velocity);
        p.userData.velocity.y -= 0.002; // Gravity
        p.userData.life -= 0.02;
        p.material.opacity = p.userData.life;
        
        if (p.userData.life <= 0) {
            scene.remove(p);
            particles.splice(i, 1);
        }
    }

    renderer.render(scene, camera);
}

// --- Helpers & Listeners ---

function onWindowResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
}

function updateStatus(text, state) {
    if (ui.statusText.innerText !== text) {
        ui.statusText.innerText = text;
        ui.pulseDot.className = 'pulse-dot ' + state;
    }
}

function setupUIControls() {
    const btns = document.querySelectorAll('.control-btn:not(.danger)');
    
    btns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            btns.forEach(b => b.classList.remove('active'));
            e.currentTarget.classList.add('active');
            
            // Extract the shape ID from btn-XYZ
            currentShape = e.currentTarget.id.replace('btn-', '');
            
            // Haptic
            if (navigator.vibrate) navigator.vibrate(10);
        });
    });

    document.getElementById('btn-clear').addEventListener('click', () => {
        flowers.forEach(flower => scene.remove(flower));
        flowers = [];
        if (navigator.vibrate) navigator.vibrate([10, 30, 10]);
    });
}
