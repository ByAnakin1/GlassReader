// settings.js - Lógica separada + Carga de HTML externo
const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');

const SettingsManager = {
    app: null,

    init: async (appInstance) => {
        SettingsManager.app = appInstance;
        await SettingsManager.loadHTML(); // Cargar el diseño
        SettingsManager.attachListeners(); // Conectar funcionalidad
        SettingsManager.renderFolders();   // Mostrar carpetas actuales
        SettingsManager.restoreState();    // Poner los inputs en su sitio (color, zoom, etc.)
    },

    // Lee el archivo HTML y lo mete en el contenedor
    loadHTML: () => {
        return new Promise((resolve) => {
            const settingsPath = path.join(__dirname, 'settings.html');
            fs.readFile(settingsPath, 'utf8', (err, data) => {
                if (!err) {
                    const container = document.getElementById('view-settings');
                    if (container) container.innerHTML = data;
                } else {
                    console.error("Error cargando settings.html", err);
                }
                resolve();
            });
        });
    },

    restoreState: () => {
        // Restaurar estado visual de los controles basado en el estado actual de la app
        const app = SettingsManager.app;
        
        // Zoom
        const zoomInput = document.getElementById('set-zoom');
        if(zoomInput) zoomInput.value = app.state.zoom;

        // Animación
        const animCheck = document.getElementById('chk-anim');
        if(animCheck) animCheck.checked = app.state.animEnabled;

        // Opacidad (aprox, ya que es variable CSS)
        const opacityInput = document.getElementById('set-opacity');
        const currentOp = getComputedStyle(document.documentElement).getPropertyValue('--app-opacity').trim();
        if(opacityInput && currentOp) opacityInput.value = parseFloat(currentOp) * 100;
        
        // Color activo visual
        const currentColor = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        document.querySelectorAll('.color-btn').forEach(btn => {
            if(btn.dataset.color.toLowerCase() === currentColor.toLowerCase()) {
                btn.classList.add('ring-white');
            } else {
                btn.classList.remove('ring-white');
            }
        });
    },

    attachListeners: () => {
        // Opacidad
        const opInput = document.getElementById('set-opacity');
        const opVal = document.getElementById('opacity-val');
        if(opInput) {
            opInput.addEventListener('input', (e) => {
                const val = e.target.value;
                document.documentElement.style.setProperty('--app-opacity', val / 100);
                if(opVal) opVal.innerText = `${val}%`;
            });
        }

        // Zoom (Fix salto layout)
        const zoomInput = document.getElementById('set-zoom');
        if(zoomInput) {
            zoomInput.addEventListener('input', (e) => {
                const val = e.target.value;
                SettingsManager.app.state.zoom = val;
                document.documentElement.style.setProperty('--card-width', `${val}px`);
            });
        }

        // Animación
        const animCheck = document.getElementById('chk-anim');
        if(animCheck) {
            animCheck.addEventListener('change', (e) => {
                SettingsManager.app.state.animEnabled = e.target.checked;
            });
        }

        // Colores
        document.querySelectorAll('.color-btn').forEach(el => {
            el.addEventListener('click', (e) => {
                const color = e.target.dataset.color;
                document.documentElement.style.setProperty('--accent', color);
                
                // Calcular glow
                const r = parseInt(color.slice(1,3),16);
                const g = parseInt(color.slice(3,5),16);
                const b = parseInt(color.slice(5,7),16);
                document.documentElement.style.setProperty('--accent-glow', `rgba(${r},${g},${b},0.4)`);

                // UI Update
                document.querySelectorAll('.color-btn').forEach(c => c.classList.remove('ring-white'));
                e.target.classList.add('ring-white');
            });
        });

        // Botones
        const btnAdd = document.getElementById('btn-add-folder');
        if(btnAdd) {
            btnAdd.addEventListener('click', async () => {
                const p = await ipcRenderer.invoke('add-folder');
                if(p){ 
                    SettingsManager.app.state.paths = p;
                    SettingsManager.renderFolders();
                    SettingsManager.app.loadLib();
                }
            });
        }

        const btnClear = document.getElementById('btn-clear-cache');
        if(btnClear) {
            btnClear.addEventListener('click', async () => {
                await ipcRenderer.invoke('clear-cache');
                SettingsManager.app.loadLib();
                // Feedback visual simple
                btnClear.innerText = "¡Listo!";
                setTimeout(() => btnClear.innerText = "Resetear Base de Datos", 2000);
            });
        }
    },

    renderFolders: () => {
        const d = document.getElementById('folder-list');
        if(!d) return;
        d.innerHTML = '';
        
        if (SettingsManager.app.state.paths.length === 0) {
            d.innerHTML = `<div class="text-xs text-gray-500 text-center italic py-2">No hay rutas añadidas</div>`;
            return;
        }

        SettingsManager.app.state.paths.forEach(p => {
            const item = document.createElement('div');
            item.className = "group flex justify-between items-center text-xs text-gray-300 bg-black/20 p-2.5 rounded-lg border border-white/5 hover:border-white/10 transition-colors";
            item.innerHTML = `
                <div class="flex items-center gap-2 overflow-hidden">
                    <svg class="w-3.5 h-3.5 text-gray-500 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"></path></svg>
                    <span class="truncate" title="${p}">${p}</span>
                </div>
                <button class="text-gray-600 hover:text-red-500 p-1 rounded hover:bg-red-500/10 transition opacity-0 group-hover:opacity-100">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
                </button>
            `;
            item.querySelector('button').onclick = async () => {
                const n = await ipcRenderer.invoke('remove-folder', p);
                SettingsManager.app.state.paths = n;
                SettingsManager.renderFolders();
                SettingsManager.app.loadLib();
            };
            d.appendChild(item);
        });
    }
};

module.exports = SettingsManager;