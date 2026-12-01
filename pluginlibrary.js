/**
 * Busy Tag Plugin System library
 * Provides a standardized interface for plugins to interact with the Busy Tag device
 */
(function () {
    // Internal state
    let _isActive = false;
    let _activatePending = false;
    let _isInitialized = false;
    let _config = {};
    let _patterns = []; // Store pattern list when received
    let _commandQueue = [];
    let _processingQueue = false;
    let _processingDelay = 50; // milliseconds between commands
    let _secureStorageCallbacks = {};
    let _secureStorageCallbackId = 0;
    let _fileBridgeCallbacks = {};
    let _fileBridgeCallbackId = 0;
    let _httpBridgeCallbacks = {};
    let _httpBridgeCallbackId = 0;
    let _bufferedDataStore = {}; // Store for large data chunks
    let _bufferKeyCounter = 0;   // To generate unique keys

    function processNextCommand() {
        if (_commandQueue.length === 0) {
            _processingQueue = false;
            return;
        }

        _processingQueue = true;
        const command = _commandQueue.shift();

        // Schedule next command with a delay
        setTimeout(processNextCommand, _processingDelay);

        // Execute the command
        window.location.href = command.url;
    }

    // Try to load config from localStorage at startup
    try {
        const storedConfig = localStorage.getItem('pluginConfig');
        if (storedConfig) {
            _config = JSON.parse(storedConfig);
        }
    } catch (error) {
        console.error('Error loading initial config from localStorage:', error);
    }

    // Create the plugin library object
    window.busyTagPlugin = {
        // Public method to fire events
        fireEvent: function (eventName, data) {
            const event = new CustomEvent('busytag:' + eventName, { detail: data, bubbles: true, cancelable: true });
            window.dispatchEvent(event);
            return true;
        },

        queueCommand: function (url, dedupeKey, bufferKey) {
            // Coalesce: a command still waiting in the queue is stale the
            // moment a newer one of the same kind arrives — only the latest
            // matters (e.g. the newest clock frame). Drop the superseded
            // command and free any image/animation buffer it was holding.
            // Without this, while the WebView is backgrounded and its drain
            // timer is throttled, the queue fills to the 250 cap and then
            // flushes in a burst when the window is restored. Commands with no
            // dedupeKey (patterns, config, bridge calls with callbacks) are
            // never coalesced — they must all run.
            if (dedupeKey) {
                _commandQueue = _commandQueue.filter(function (c) {
                    if (c.dedupeKey !== dedupeKey) return true;
                    if (c.bufferKey && _bufferedDataStore.hasOwnProperty(c.bufferKey)) {
                        delete _bufferedDataStore[c.bufferKey];
                    }
                    return false;
                });
            }

            if (_commandQueue.length >= 250) {
                console.error('Command queue overfilled');
                // Drop the rejected command's buffer so it doesn't leak.
                if (bufferKey && _bufferedDataStore.hasOwnProperty(bufferKey)) {
                    delete _bufferedDataStore[bufferKey];
                }
                return false;
            }

            _commandQueue.push({ url: url, dedupeKey: dedupeKey, bufferKey: bufferKey, timestamp: Date.now() });

            if (!_processingQueue) {
                processNextCommand();
            }
            return true;
        },

        // Safely send a command to the native app.
        // dedupeKey (optional): commands sharing a key supersede each other
        // while queued — pass it only for "latest wins" state updates.
        sendCommand: function (command, params = {}, dedupeKey) {
            // Build the query string from params
            const queryParams = Object.entries(params)
                .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
                .join('&');

            // Construct the full URL
            const url = `busytag://${command}${queryParams ? '?' + queryParams : ''}`;
            return this.queueCommand(url, dedupeKey, params.bufferKey);
        },

        // Core plugin lifecycle methods
        initialize: function (configJson) {
            try {
                // Parse config from parameter or use already loaded config
                if (configJson) {
                    _config = JSON.parse(configJson);
                    localStorage.setItem('pluginConfig', configJson);
                }

                // Fire initialization event with the config
                this.fireEvent('initialized', _config);
                _isInitialized = true;
                if (_activatePending) {
                    this.activate();
                }
                return true;
            } catch (error) {
                console.error('Error initializing plugin:', error);
                return false;
            }
        },

        activate: function () {
            if (_isInitialized) {
                _isActive = true;
                this.fireEvent('activated');
            } else {
                _activatePending = true;
            }
            return true;
        },

        deactivate: function () {
            _isActive = false;
            _activatePending = false;
            this.fireEvent('deactivated');
            return true;
        },

        // Helper methods for common tasks
        getConfig: function () {
            return _config;
        },

        saveConfig: function (config) {
            try {
                _config = config;
                const configJson = JSON.stringify(config);
                localStorage.setItem('pluginConfig', configJson);
                this.fireEvent('configUpdated', config);
                return this.sendCommand('saveConfig', { data: configJson });
            } catch (error) {
                console.error('Error saving config:', error);
                return false;
            }
        },

        requestCurrentConfig: function () {
            try {
                this.fireEvent('configRequested');
                const configJson = JSON.stringify(_config);
                return this.sendCommand('saveConfig', { data: configJson });
            } catch (error) {
                console.error('Error requesting current config:', error);
                return false;
            }
        },

        // Device interaction methods
        setImage: function (base64ImageData) {
            if (!_isActive) {
                console.warn('Plugin attempted to set image while inactive. Request ignored.');
                return false;
            }
            // If passed a complete data URL, extract just the base64 data
            if (base64ImageData && base64ImageData.startsWith('data:image')) {
                base64ImageData = base64ImageData.split(',')[1];
            }

            // Use buffering to avoid URI length limits
            try {
                // Generate a unique key for this data chunk
                const bufferKey = 'image_' + (++_bufferKeyCounter);

                // Store the data in the buffer
                _bufferedDataStore[bufferKey] = base64ImageData;

                // Send command with only the buffer key reference.
                // Coalesced: only the most recent image needs to reach the device.
                return this.sendCommand('setImage', { bufferKey: bufferKey }, 'setImage');
            } catch (error) {
                console.error('Error buffering image data:', error);
                return false;
            }
        },

        setLedColor: function (hexColor, ledBits = 127) {
            if (!_isActive) {
                console.warn('Plugin attempted to set LED color while inactive. Request ignored.');
                return false;
            }
            return this.sendCommand('setLedColor', { color: hexColor, ledBits: ledBits }, 'setLedColor');
        },

        updatePreview: function (base64ImageData) {
            if (base64ImageData && base64ImageData.startsWith('data:image')) {
                base64ImageData = base64ImageData.split(',')[1];
            }

            // Use buffering to avoid URI length limits
            try {
                // Generate a unique key for this data chunk
                const bufferKey = 'preview_' + (++_bufferKeyCounter);

                // Store the data in the buffer
                _bufferedDataStore[bufferKey] = base64ImageData;

                // Send command with only the buffer key reference.
                // Coalesced: only the most recent preview needs to render.
                return this.sendCommand('updatePreview', { bufferKey: bufferKey }, 'updatePreview');
            } catch (error) {
                console.error('Error buffering preview data:', error);
                return false;
            }
        },

        setLedPreview: function (hexColor, ledBits = 127) {
            return this.sendCommand('setLedPreview', { color: hexColor, ledBits: ledBits }, 'setLedPreview');
        },

        setAnimation: function (framesData, options = {}) {
            if (!_isActive) {
                console.warn('Plugin attempted to set animation while inactive. Request ignored.');
                return false;
            }

            if (!Array.isArray(framesData) || framesData.length === 0) {
                console.warn('setAnimation called with invalid or empty data.');
                return false;
            }

            try {
                // Generate a unique key for this data chunk
                const bufferKey = 'frames_' + (++_bufferKeyCounter);

                // Sanitize frame data (remove data:image prefix if present)
                const sanitizedFrames = framesData.map(frame => {
                    let imageData = frame.imageData;
                    if (imageData && typeof imageData === 'string' && imageData.startsWith('data:image')) {
                        imageData = imageData.split(',')[1];
                    }
                    return { ...frame, imageData: imageData };
                });

                // Store the data (as JSON string for easier native retrieval)
                _bufferedDataStore[bufferKey] = JSON.stringify(sanitizedFrames);

                // Prepare animation options
                const params = {
                    bufferKey: bufferKey,
                    loop: options?.loop === true ? "true" : "false",
                    loopCount: options?.loopCount || 0
                };

                // Send a single command with all the necessary data.
                // Coalesced: only the most recent animation needs to play.
                return this.sendCommand('setAnimation', params, 'setAnimation');
            } catch (error) {
                console.error('Error setting animation:', error);
                return false;
            }
        },

        log: function (message) {
            // Consider sending logs to native for better debugging if needed
            console.log(message);
            // Example: this.sendCommand('log', { message: message });
        },

        openUrl: function (url) {
            if (!url) {
                console.error('Error: URL is required for openUrl method');
                return false;
            }
            return this.sendCommand('openUrl', { url: url });
        },

        // Pattern-related methods
        requestPatterns: function () {
            return this.sendCommand('getPatterns', {});
        },

        getPatterns: function () {
            return _patterns;
        },

        playPattern: function (patternName, loopPattern = false) {
            if (!_isActive) {
                console.warn('Plugin attempted to play pattern while inactive. Request ignored.');
                return false;
            }
            return this.sendCommand('playPattern', { name: patternName, loop: loopPattern });
        },

        stopPattern: function () {
            if (!_isActive) {
                console.warn('Plugin attempted to stop pattern while inactive. Request ignored.');
                return false;
            }
            return this.sendCommand('stopPattern', {});
        },

        // Receive pattern list from the host application
        receivePatterns: function (patternsJson) {
            try {
                if (typeof patternsJson === 'string') {
                    _patterns = JSON.parse(patternsJson);
                } else {
                    _patterns = patternsJson; // Assume already parsed
                }
                this.fireEvent('patternsReceived', _patterns);
                return true;
            } catch (error) {
                console.error('Error receiving patterns:', error);
                return false;
            }
        },

        // Internal function callable by the native host to retrieve buffered data
        // Returns data as a Base64 encoded UTF-8 string.
        _getAndClearBufferedData: function (key) {
            if (_bufferedDataStore.hasOwnProperty(key)) {
                const jsonData = _bufferedDataStore[key]; // Get the stored JSON string
                delete _bufferedDataStore[key]; // Clear the data after retrieval
                console.log(`Retrieved and cleared buffered data for key: ${key}`);

                try {
                    // --- Base64 Encoding with UTF-8 support ---
                    // 1. Convert the UTF-8 JSON string to a percent-encoded string
                    const utf8Encoded = encodeURIComponent(jsonData);
                    // 2. Convert percent-encoded string to a binary string that btoa can handle
                    const binaryString = unescape(utf8Encoded);
                    // 3. Base64 encode the binary string
                    const base64Data = btoa(binaryString);
                    return base64Data;
                } catch (error) {
                    console.error(`Error Base64 encoding data for key ${key}:`, error);
                    // Return null or an empty string to indicate failure
                    return null;
                }
            } else {
                console.error(`Buffered data not found for key: ${key}`);
                return null; // Indicate data not found (will become "null" string in C#)
            }
        },
    };

    // Secure Storage sub-object remains the same
    window.busyTagPlugin.secureStorage = {
        setItem: function (key, value) {
            if (!key) {
                console.error('Error: Key is required for secureStorage.setItem');
                return false;
            }
            return window.busyTagPlugin.sendCommand('secureStorage', {
                action: 'setItem',
                key: key,
                value: value || ''
            });
        },
        getItem: function (key) {
            return new Promise((resolve, reject) => {
                if (!key) {
                    console.error('Error: Key is required for secureStorage.getItem');
                    reject(new Error('Key is required'));
                    return;
                }
                const callbackId = 'secure_storage_' + (++_secureStorageCallbackId);
                _secureStorageCallbacks[callbackId] = { resolve: resolve, reject: reject, timestamp: Date.now() };

                const success = window.busyTagPlugin.sendCommand('secureStorage', {
                    action: 'getItem',
                    key: key,
                    callbackId: callbackId
                });

                if (!success) {
                    reject(new Error('Failed to send secure storage request'));
                    delete _secureStorageCallbacks[callbackId]; // Clean up immediately on send failure
                } else {
                    // Set a timeout to clean up if no response is received
                    setTimeout(() => {
                        if (_secureStorageCallbacks[callbackId]) {
                            _secureStorageCallbacks[callbackId].reject(new Error('Secure storage request timed out for key: ' + key));
                            delete _secureStorageCallbacks[callbackId];
                        }
                    }, 10000); // 10 second timeout
                }
            });
        },
        removeItem: function (key) {
            if (!key) {
                console.error('Error: Key is required for secureStorage.removeItem');
                return false;
            }
            return window.busyTagPlugin.sendCommand('secureStorage', {
                action: 'removeItem',
                key: key
            });
        },
        _handleResponse: function (callbackId, value, error) {
            const callback = _secureStorageCallbacks[callbackId];
            if (callback) {
                if (error) {
                    callback.reject(new Error(error));
                } else {
                    callback.resolve(value);
                }
                delete _secureStorageCallbacks[callbackId]; // Clean up after handling
                return true;
            } else {
                console.warn('Received secure storage response for unknown or timed out callbackId:', callbackId);
                return false;
            }
        }
    };

    // File bridge: read host filesystem files declared in manifest.json's fileAccess.
    // Returns Promises. Reads outside declared patterns reject with PermissionDenied.
    function _fileBridgeRequest(action, path) {
        return new Promise((resolve, reject) => {
            if (!path) {
                reject(new Error('Path is required for fs.' + action));
                return;
            }
            const callbackId = 'file_bridge_' + (++_fileBridgeCallbackId);
            _fileBridgeCallbacks[callbackId] = { resolve: resolve, reject: reject, timestamp: Date.now() };

            const success = window.busyTagPlugin.sendCommand('fileBridge', {
                action: action,
                path: path,
                callbackId: callbackId
            });

            if (!success) {
                delete _fileBridgeCallbacks[callbackId];
                reject(new Error('Failed to send file bridge request'));
                return;
            }
            setTimeout(() => {
                if (_fileBridgeCallbacks[callbackId]) {
                    _fileBridgeCallbacks[callbackId].reject(
                        new Error('File bridge request timed out for: ' + path));
                    delete _fileBridgeCallbacks[callbackId];
                }
            }, 10000);
        });
    }

    window.busyTagPlugin.fs = {
        readText: function (path) {
            return _fileBridgeRequest('readText', path);
        },
        readBytes: function (path) {
            // Resolves to a base64 string.
            return _fileBridgeRequest('readBytes', path);
        },
        exists: function (path) {
            return _fileBridgeRequest('exists', path).then(v => v === 'true' || v === true);
        },
        listDir: function (path) {
            return _fileBridgeRequest('listDir', path).then(v => {
                try { return JSON.parse(v); } catch (e) { return []; }
            });
        },
        _handleResponse: function (callbackId, value, error) {
            const callback = _fileBridgeCallbacks[callbackId];
            if (!callback) {
                console.warn('Received file bridge response for unknown callbackId:', callbackId);
                return false;
            }
            if (error) {
                callback.reject(new Error(error));
            } else {
                callback.resolve(value);
            }
            delete _fileBridgeCallbacks[callbackId];
            return true;
        }
    };

    // HTTP bridge: host-side HTTP requests for plugins that need to call APIs without browser CORS.
    // Returns a Promise that resolves to { status, headers, body }. Rejects on transport errors.
    window.busyTagPlugin.http = {
        request: function (options) {
            return new Promise((resolve, reject) => {
                if (!options || !options.url) {
                    reject(new Error('http.request: options.url is required'));
                    return;
                }
                const callbackId = 'http_bridge_' + (++_httpBridgeCallbackId);
                _httpBridgeCallbacks[callbackId] = { resolve: resolve, reject: reject, timestamp: Date.now() };

                const success = window.busyTagPlugin.sendCommand('httpBridge', {
                    callbackId: callbackId,
                    payload: JSON.stringify(options)
                });

                if (!success) {
                    delete _httpBridgeCallbacks[callbackId];
                    reject(new Error('Failed to send HTTP bridge request'));
                    return;
                }
                setTimeout(() => {
                    if (_httpBridgeCallbacks[callbackId]) {
                        _httpBridgeCallbacks[callbackId].reject(
                            new Error('HTTP bridge request timed out: ' + options.url));
                        delete _httpBridgeCallbacks[callbackId];
                    }
                }, 35000);
            });
        },
        _handleResponse: function (callbackId, valueJson, error) {
            const callback = _httpBridgeCallbacks[callbackId];
            if (!callback) {
                console.warn('Received http response for unknown callbackId:', callbackId);
                return false;
            }
            if (error) {
                callback.reject(new Error(error));
            } else {
                try {
                    callback.resolve(JSON.parse(valueJson));
                } catch (e) {
                    callback.reject(new Error('Failed to parse HTTP response JSON: ' + e.message));
                }
            }
            delete _httpBridgeCallbacks[callbackId];
            return true;
        }
    };

    // Signal that the library is ready and initialize
    setTimeout(function () {
        window.busyTagPlugin.fireEvent('ready');
        window.busyTagPlugin.sendCommand('libraryLoaded', {});
    }, 10);
})();
