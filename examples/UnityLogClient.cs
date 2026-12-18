using System;
using System.Collections;
using System.Collections.Generic;
using System.Text;
using UnityEngine;
using UnityEngine.Networking;

/// <summary>Runtime Debug log forwarding. No external dependencies.</summary>
[DisallowMultipleComponent]
public sealed class UnityLogClient : MonoBehaviour
{
    // Edit these defaults before building. Use HTTPS for production.
    public const string DefaultServerUrl = "http://127.0.0.1:5199";
    public const string DefaultSource = "Unity-Editor";
    public const bool AutoStart = true;
    public const bool EnableInReleaseBuild = true;

    [SerializeField] string serverUrl = DefaultServerUrl;
    [SerializeField] string source = DefaultSource;
    [SerializeField, Min(1)] int batchSize = 50;
    [SerializeField, Min(0.01f)] float flushInterval = 0.2f;
    [SerializeField, Min(1)] int maxQueueSize = 2000;
    [SerializeField, Min(1)] int requestTimeout = 5;
    [SerializeField, Min(1)] int maxRetryDelay = 30;
    [SerializeField] bool includeInfo = true;
    [SerializeField] bool includeWarning = true;
    [SerializeField] bool includeError = true;

    public static UnityLogClient Instance { get; private set; }
    readonly object gate = new object();
    readonly Queue<LogPayload> queue = new Queue<LogPayload>();
    Coroutine worker;
    UnityWebRequest activeRequest;
    bool accepting, flushRequested, quitting;
    int droppedCount;
    string lastError;
    int capacity;
    bool captureInfo, captureWarning, captureError;
    string captureSource;

    public int PendingCount { get { lock (gate) return queue.Count; } }
    public int DroppedCount { get { lock (gate) return droppedCount; } }
    public string LastError => lastError;
    public bool IsSending => activeRequest != null;

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)]
    static void ResetStatics()
    {
        if (!ReferenceEquals(Instance, null))
            Application.logMessageReceivedThreaded -= Instance.OnLog;
        Instance = null;
    }

    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
    static void Bootstrap()
    {
        if (AutoStart && (Debug.isDebugBuild || EnableInReleaseBuild)) EnsureInstance();
    }

    public static UnityLogClient EnsureInstance()
    {
        if (Instance != null) return Instance;
        return new GameObject("[UnityLogClient]").AddComponent<UnityLogClient>();
    }

    void Awake()
    {
        if (Instance != null && Instance != this) { Destroy(this); return; }
        Instance = this;
        // Auto-created object is a root; manually attached instances should also be roots.
        DontDestroyOnLoad(transform.root.gameObject);
    }

    void OnEnable()
    {
        if (Instance != this || quitting) return;
        lock (gate)
        {
            capacity = Mathf.Max(1, maxQueueSize);
            captureSource = source;
            captureInfo = includeInfo;
            captureWarning = includeWarning;
            captureError = includeError;
            accepting = true;
        }
        Application.logMessageReceivedThreaded += OnLog;
        worker = StartCoroutine(SendLoop());
    }

    void OnDisable()
    {
        if (Instance != this) return;
        lock (gate) accepting = false;
        Application.logMessageReceivedThreaded -= OnLog;
        if (worker != null) { StopCoroutine(worker); worker = null; }
        if (activeRequest != null)
        {
            activeRequest.Abort();
            activeRequest.Dispose();
            activeRequest = null;
        }
    }

    void OnDestroy() { if (Instance == this) Instance = null; }
    void OnApplicationPause(bool paused) { if (paused) Flush(); }
    void OnApplicationQuit() { quitting = true; Flush(); }

    /// <summary>Call from Unity main thread. Existing queued entries keep their original source.</summary>
    public void Configure(string url, string logSource)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) ||
            (uri.Scheme != "http" && uri.Scheme != "https") ||
            !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment))
            throw new ArgumentException("Expected an HTTP(S) server base URL.", nameof(url));
        serverUrl = url.TrimEnd('/');
        source = logSource ?? DefaultSource;
        lock (gate) captureSource = source;
        Flush();
    }

    /// <summary>Request immediate sending on the next coroutine iteration (main thread).</summary>
    public void Flush() { flushRequested = true; }

    /// <summary>Yield before a controlled exit; does not guarantee delivery.</summary>
    public IEnumerator FlushAndWait(float timeoutSeconds = 3f)
    {
        Flush();
        float deadline = Time.realtimeSinceStartup + Mathf.Max(0, timeoutSeconds);
        while (PendingCount > 0 && Time.realtimeSinceStartup < deadline) yield return null;
    }

    // May run on any thread. Do not call Unity APIs here.
    void OnLog(string message, string stackTrace, LogType type)
    {
        string level;
        switch (type)
        {
            case LogType.Error: case LogType.Exception: case LogType.Assert: level = "Error"; break;
            case LogType.Warning: level = "Warning"; break;
            case LogType.Log: level = "Info"; break;
            default: level = "Debug"; break;
        }
        lock (gate)
        {
            if (!accepting) return;
            if ((level == "Info" && !captureInfo) || (level == "Warning" && !captureWarning) ||
                (level == "Error" && !captureError)) return;
            // Drop newest on overflow, preserving the in-flight head and FIFO order.
            if (queue.Count >= capacity) { droppedCount++; return; }
            queue.Enqueue(new LogPayload {
                timestampMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                level = level, source = captureSource, message = message,
                stackTrace = string.IsNullOrEmpty(stackTrace) ? null : stackTrace
            });
        }
    }

    IEnumerator SendLoop()
    {
        float nextSend = 0;
        int failures = 0;
        while (true)
        {
            // Manual flush can bypass normal interval, but not failure backoff.
            if (PendingCount == 0 || (Time.realtimeSinceStartup < nextSend && (!flushRequested || failures > 0)))
            { yield return null; continue; }
            flushRequested = false;
            int limit = Mathf.Max(1, batchSize);
            for (int i = 0; i < limit; i++)
            {
                LogPayload entry;
                lock (gate) entry = queue.Count == 0 ? null : queue.Peek();
                if (entry == null) break;
                UnityWebRequestAsyncOperation operation = null;
                bool success = false;
                try
                {
                    string json = JsonUtility.ToJson(entry);
                    activeRequest = new UnityWebRequest(serverUrl.TrimEnd('/') + "/log", "POST");
                    activeRequest.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(json));
                    activeRequest.downloadHandler = new DownloadHandlerBuffer();
                    activeRequest.SetRequestHeader("Content-Type", "application/json");
                    activeRequest.timeout = Mathf.Max(1, requestTimeout);
                    operation = activeRequest.SendWebRequest();
                }
                catch (Exception ex) { lastError = ex.Message; }
                if (operation != null)
                {
                    // Also enforce a real-time deadline on platforms with limited timeout support.
                    float deadline = Time.realtimeSinceStartup + Mathf.Max(1, requestTimeout);
                    while (!operation.isDone && Time.realtimeSinceStartup < deadline) yield return null;
                    if (!operation.isDone) { activeRequest.Abort(); lastError = "Request timeout"; }
                    else
                    {
                        success = activeRequest.result == UnityWebRequest.Result.Success &&
                            activeRequest.responseCode >= 200 && activeRequest.responseCode < 300;
                        lastError = success ? null : $"HTTP {activeRequest.responseCode}: {activeRequest.error}";
                    }
                }
                if (activeRequest != null) { activeRequest.Dispose(); activeRequest = null; }
                if (!success)
                {
                    failures = Mathf.Min(failures + 1, 16);
                    nextSend = Time.realtimeSinceStartup + Mathf.Min(Mathf.Max(1, maxRetryDelay), Mathf.Pow(2, failures - 1));
                    break;
                }
                failures = 0;
                lock (gate) queue.Dequeue();
            }
            if (failures == 0) nextSend = Time.realtimeSinceStartup + Mathf.Max(0.01f, flushInterval);
            yield return null;
        }
    }

    [Serializable]
    sealed class LogPayload
    {
        public long timestampMs;
        public string level;
        public string source;
        public string message;
        public string stackTrace;
    }
}
