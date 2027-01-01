export const SCREEN_HELPER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class GoblinScreenHelper
{
    private const int WH_KEYBOARD_LL = 13;
    private const int WH_MOUSE_LL = 14;
    private const int WM_MOUSEMOVE = 0x0200;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const int WM_MBUTTONDOWN = 0x0207;
    private const int WM_MOUSEWHEEL = 0x020A;
    private const int WM_XBUTTONDOWN = 0x020B;
    private const int WM_MOUSEHWHEEL = 0x020E;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int WM_KEYUP = 0x0101;
    private const int WM_SYSKEYUP = 0x0105;
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WM_MOUSEACTIVATE = 0x0021;
    private const int MA_NOACTIVATE = 3;
    private const int UOI_NAME = 2;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint SWP_NOOWNERZORDER = 0x0200;
    private const int LOGPIXELSX = 88;
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; public POINT(int x, int y) { X = x; Y = y; } }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KBDLLHOOKSTRUCT { public uint vkCode; public uint scanCode; public uint flags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    private delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr GetModuleHandle(string lpModuleName);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")]
    private static extern int GetDeviceCaps(IntPtr hdc, int nIndex);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);
    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
    private static readonly object OutLock = new object();
    private static ApplicationContext appContext;
    private static System.Windows.Forms.Timer pumpTimer;
    private static AskForm askForm;
    private static BannerForm bannerForm;
    private static IntPtr mouseHook = IntPtr.Zero;
    private static IntPtr keyboardHook = IntPtr.Zero;
    private static HookProc mouseProc;
    private static HookProc keyboardProc;
    private static int state = 0;
    private static volatile bool inputClosed = false;
    private static volatile bool pauseRequested = false;
    private static volatile bool cancelAction = false;
    private static volatile bool acting = false;
    private static volatile bool exiting = false;
    private static bool pendingExit = false;
    private static bool deciding = false;
    private static long lastMouseDownTick = 0;
    private static bool lastMouseDownInjected = true;
    private static int moveStartX = 0;
    private static int moveStartY = 0;
    private static long lastMoveTick = 0;
    private static int lastCaptureLeft = 0;
    private static int lastCaptureTop = 0;
    private static int lastCaptureWidth = 0;
    private static int lastCaptureHeight = 0;
    private static int lastImageWidth = 0;
    private static int lastImageHeight = 0;
    private static double lastScale = 1.0;
    private static int lastMonitorIndex = 0;
    private static readonly List<ushort> heldKeys = new List<ushort>();
    private static int heldMouseButton = 0;
    private static readonly object inputLock = new object();
    private static readonly string testPauseEnv = Environment.GetEnvironmentVariable("GOBLIN_HAND_SCREEN_TEST_PAUSE") ?? "";
    private static readonly bool testNoAutoPause = TestFlag("GOBLIN_HAND_SCREEN_TEST_NO_AUTO_PAUSE");
    private static readonly bool testFailHooks = TestFlag("GOBLIN_HAND_SCREEN_TEST_FAIL_HOOKS");
    private static readonly bool testFailReinstall = TestFlag("GOBLIN_HAND_SCREEN_TEST_FAIL_REINSTALL");
    private static readonly bool testPauseAfterCapture = TestFlag("GOBLIN_HAND_SCREEN_TEST_PAUSE_AFTER_CAPTURE");
    private static readonly int testReinstallMs = TestInt("GOBLIN_HAND_SCREEN_TEST_REINSTALL_MS", 30000);
    private static readonly int testFailReinstallAfter = TestInt("GOBLIN_HAND_SCREEN_TEST_FAIL_REINSTALL_AFTER", 0);
    private static readonly int testLookDelayMs = TestInt("GOBLIN_HAND_SCREEN_TEST_LOOK_DELAY_MS", 0);
    private static readonly int testDragStepMs = TestInt("GOBLIN_HAND_SCREEN_TEST_DRAG_STEP_MS", 20);
    private static bool testPauseDone = false;
    private static bool testPauseAfterCaptureDone = false;
    private static long lastHookReinstallMs = 0;
    private static int reinstallCount = 0;
    private static long lastBannerTopMs = 0;
    private static volatile bool displayChanged = false;
    private static int ownAskLeft = 0;
    private static int ownAskTop = 0;
    private static int ownAskWidth = 0;
    private static int ownAskHeight = 0;
    private static bool ownAskVisible = false;
    private static int ownBannerLeft = 0;
    private static int ownBannerTop = 0;
    private static int ownBannerWidth = 0;
    private static int ownBannerHeight = 0;
    private static bool ownBannerVisible = false;

    static GoblinScreenHelper()
    {
        Json.MaxJsonLength = int.MaxValue;
    }

    private static bool TestFlag(string name)
    {
        return testPauseEnv == "1" && Environment.GetEnvironmentVariable(name) == "1";
    }

    private static int TestInt(string name, int fallback)
    {
        if (testPauseEnv != "1") return fallback;
        string raw = Environment.GetEnvironmentVariable(name);
        int value;
        if (raw != null && int.TryParse(raw, out value) && value > 0) return value;
        return fallback;
    }

    private static long NowMs()
    {
        return Clock.ElapsedMilliseconds;
    }

    private static void SetupThreadDpi()
    {
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
    }

    private static int ScalePx(float scale, int value)
    {
        return (int)Math.Round(value * scale);
    }

    private static float PrimaryDpiScale()
    {
        try
        {
            IntPtr dc = GetDC(IntPtr.Zero);
            if (dc != IntPtr.Zero)
            {
                try
                {
                    int dpi = GetDeviceCaps(dc, LOGPIXELSX);
                    if (dpi > 0) return dpi / 96f;
                }
                finally { ReleaseDC(IntPtr.Zero, dc); }
            }
        }
        catch (Exception) { }
        return 1f;
    }

    private static void OnDisplaySettingsChanged(object sender, EventArgs e)
    {
        displayChanged = true;
    }

    public static void Run()
    {
        SetupThreadDpi();
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (Exception) { }
        try { SetProcessDPIAware(); } catch (Exception) { }
        try { Microsoft.Win32.SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged; } catch (Exception) { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        appContext = new ApplicationContext();
        Thread reader = new Thread(ReadLoop);
        reader.IsBackground = true;
        reader.Start();
        pumpTimer = new System.Windows.Forms.Timer();
        pumpTimer.Interval = 10;
        pumpTimer.Tick += delegate { Pump(); };
        pumpTimer.Start();
        Application.Run(appContext);
        Cleanup();
    }

    private static void ReadLoop()
    {
        while (true)
        {
            string line;
            try { line = Console.In.ReadLine(); }
            catch (Exception) { break; }
            if (line == null) break;
            Lines.Enqueue(line);
        }
        inputClosed = true;
    }

    private static void ApplyPauseRequest()
    {
        if (!pauseRequested) return;
        pauseRequested = false;
        if (state == 2) EnterPause();
    }

    private static void Pump()
    {
        if (exiting) return;
        ApplyPauseRequest();
        string line;
        while (Lines.TryDequeue(out line))
        {
            ApplyPauseRequest();
            try { Handle(line); }
            catch (Exception ex) { EmitError(null, ex.Message); }
        }
        if (state >= 1 && state <= 3)
        {
            int interval = testPauseEnv == "1" ? testReinstallMs : 30000;
            if (NowMs() - lastHookReinstallMs >= interval)
            {
                if (!ReinstallHooks()) EndSession("could not reinstall input hooks");
            }
        }
        if (displayChanged)
        {
            displayChanged = false;
            if (bannerForm != null)
            {
                bannerForm.ApplyScale(PrimaryDpiScale());
                bannerForm.PlaceTopCenter();
                bannerForm.ReassertTopMost();
                lastBannerTopMs = NowMs();
                UpdateOwnBounds();
            }
            if (askForm != null && askForm.Visible)
            {
                askForm.PlaceOnPrimary();
                UpdateOwnBounds();
            }
        }
        if (bannerForm != null && bannerForm.Visible && (state == 2 || state == 3) && NowMs() - lastBannerTopMs >= 2000)
        {
            lastBannerTopMs = NowMs();
            bannerForm.ReassertTopMost();
        }
        ApplyPauseRequest();
        if (pendingExit)
        {
            pendingExit = false;
            Cleanup();
            if (appContext != null) appContext.ExitThread();
            return;
        }
        if (inputClosed)
        {
            Cleanup();
            if (appContext != null) appContext.ExitThread();
        }
    }

    private static void Emit(Dictionary<string, object> obj)
    {
        lock (OutLock)
        {
            try
            {
                Console.Out.WriteLine(Json.Serialize(obj));
                Console.Out.Flush();
            }
            catch (Exception) { }
        }
    }

    private static void EmitState(string name, string cause)
    {
        Dictionary<string, object> obj = new Dictionary<string, object>();
        obj["type"] = "state";
        obj["state"] = name;
        if (cause != null) obj["cause"] = cause;
        Emit(obj);
    }

    private static void EmitError(string id, string message)
    {
        Dictionary<string, object> obj = new Dictionary<string, object>();
        obj["type"] = "error";
        if (id != null) obj["id"] = id;
        obj["message"] = message ?? "screen helper error";
        Emit(obj);
    }

    private static string GetString(Dictionary<string, object> obj, string key)
    {
        object value;
        if (!obj.TryGetValue(key, out value) || value == null) return null;
        return Convert.ToString(value);
    }

    private static int GetInt(Dictionary<string, object> obj, string key, int fallback)
    {
        object value;
        if (!obj.TryGetValue(key, out value) || value == null) return fallback;
        return Convert.ToInt32(value);
    }

    private static Dictionary<string, object> GetDict(Dictionary<string, object> obj, string key)
    {
        object value;
        if (!obj.TryGetValue(key, out value)) return null;
        return value as Dictionary<string, object>;
    }

    private static void Handle(string line)
    {
        object parsed = null;
        try { parsed = Json.DeserializeObject(line); }
        catch (Exception) { throw new Exception("invalid helper command"); }
        Dictionary<string, object> obj = parsed as Dictionary<string, object>;
        if (obj == null) throw new Exception("invalid helper command");
        string type = GetString(obj, "type");
        if (type == "ask")
        {
            StartAsk(GetString(obj, "name") ?? "hand", GetString(obj, "reason") ?? "");
            return;
        }
        if (type == "decide")
        {
            HandleDecide(GetString(obj, "action") ?? "");
            return;
        }
        if (type == "look")
        {
            HandleLook(GetString(obj, "id") ?? "0", GetInt(obj, "monitor", -1));
            return;
        }
        if (type == "act")
        {
            Dictionary<string, object> act = GetDict(obj, "act");
            if (act == null) act = obj;
            HandleAct(GetString(obj, "id") ?? "0", act);
            return;
        }
        if (type == "test_pause")
        {
            if (testPauseEnv == "1") RequestPause();
            else EmitError(null, "test pause is disabled");
            return;
        }
        if (type == "stop")
        {
            EndSession("stopped");
            return;
        }
        throw new Exception("unknown helper command");
    }

    private static void StartAsk(string name, string reason)
    {
        if (state != 0)
        {
            EmitError(null, "screen session is already open");
            return;
        }
        state = 1;
        if (!InstallHooks())
        {
            state = 0;
            RemoveHooks();
            EmitError(null, "could not install input hooks: screen control needs input hooks to pause");
            pendingExit = true;
            return;
        }
        askForm = new AskForm(name, reason);
        askForm.AllowClicked += delegate { if (UserMouseClick()) Decide(true); };
        askForm.DenyClicked += delegate { if (UserMouseClick()) Decide(false); };
        askForm.FormClosing += delegate(object sender, FormClosingEventArgs e)
        {
            if (state == 1 && !deciding)
            {
                e.Cancel = true;
                askForm.BeginInvoke(new Action(delegate { if (state == 1 && !deciding) Decide(false); }));
            }
        };
        askForm.Show();
        UpdateOwnBounds();
        EmitState("asking", null);
    }

    private static void HandleDecide(string action)
    {
        if (state == 1 && action == "allow")
        {
            Decide(true);
            return;
        }
        if (state == 1 && action == "deny")
        {
            Decide(false);
            return;
        }
        if (state == 3 && action == "continue")
        {
            Resume();
        }
    }

    private static void Decide(bool allow)
    {
        if (state != 1) return;
        deciding = true;
        AskForm old = askForm;
        askForm = null;
        if (old != null)
        {
            try { old.Hide(); } catch (Exception) { }
            try { old.Dispose(); } catch (Exception) { }
        }
        deciding = false;
        UpdateOwnBounds();
        if (!allow)
        {
            state = 4;
            EmitState("ended", "denied");
            pendingExit = true;
            return;
        }
        state = 2;
        cancelAction = false;
        ShowBanner(false);
        EmitState("active", null);
        if (testPauseEnv == "1" && !testNoAutoPause && !testPauseDone)
        {
            testPauseDone = true;
            System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
            t.Interval = 350;
            t.Tick += delegate
            {
                t.Stop();
                t.Dispose();
                if (state == 2) RequestPause();
            };
            t.Start();
        }
    }

    private static void Resume()
    {
        if (state != 3) return;
        if (!ReinstallHooks())
        {
            EndSession("could not reinstall input hooks");
            return;
        }
        state = 2;
        pauseRequested = false;
        ReleaseHeldInputs();
        ShowBanner(false);
        EmitState("active", null);
    }

    private static void EnterPause()
    {
        if (state != 2) return;
        state = 3;
        cancelAction = true;
        lastImageWidth = 0;
        lastImageHeight = 0;
        lastScale = 0;
        ReleaseHeldInputs();
        ShowBanner(true);
        EmitState("paused", null);
    }

    private static void EndSession(string cause)
    {
        if (state == 4) return;
        state = 4;
        cancelAction = true;
        EmitState("ended", cause);
        pendingExit = true;
    }

    private static void RequestPause()
    {
        if (state != 2) return;
        cancelAction = true;
        pauseRequested = true;
    }

    private static bool UserMouseClick()
    {
        long diff = NowMs() - lastMouseDownTick;
        return lastMouseDownTick != 0 && diff >= 0 && diff < 1000 && !lastMouseDownInjected;
    }

    private static bool InstallHooks()
    {
        if (testFailHooks) return false;
        mouseProc = MouseHookProc;
        keyboardProc = KeyboardHookProc;
        IntPtr module = GetModuleHandle(null);
        IntPtr installedMouse = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, module, 0);
        if (installedMouse == IntPtr.Zero) return false;
        IntPtr installedKeyboard = SetWindowsHookEx(WH_KEYBOARD_LL, keyboardProc, module, 0);
        if (installedKeyboard == IntPtr.Zero)
        {
            try { UnhookWindowsHookEx(installedMouse); } catch (Exception) { }
            return false;
        }
        mouseHook = installedMouse;
        keyboardHook = installedKeyboard;
        lastHookReinstallMs = NowMs();
        return true;
    }

    private static void RemoveHooks()
    {
        if (mouseHook != IntPtr.Zero) { try { UnhookWindowsHookEx(mouseHook); } catch (Exception) { } mouseHook = IntPtr.Zero; }
        if (keyboardHook != IntPtr.Zero) { try { UnhookWindowsHookEx(keyboardHook); } catch (Exception) { } keyboardHook = IntPtr.Zero; }
    }

    private static bool ReinstallHooks()
    {
        reinstallCount += 1;
        RemoveHooks();
        if (testFailReinstall) return false;
        if (testFailReinstallAfter > 0 && reinstallCount >= testFailReinstallAfter) return false;
        return InstallHooks();
    }

    private static bool IsOwnPoint(int x, int y)
    {
        if (ownAskVisible && x >= ownAskLeft && x < ownAskLeft + ownAskWidth && y >= ownAskTop && y < ownAskTop + ownAskHeight) return true;
        if (ownBannerVisible && x >= ownBannerLeft && x < ownBannerLeft + ownBannerWidth && y >= ownBannerTop && y < ownBannerTop + ownBannerHeight) return true;
        return false;
    }

    private static void UpdateOwnBounds()
    {
        if (askForm != null && askForm.Visible)
        {
            Rectangle r = askForm.Bounds;
            ownAskLeft = r.Left;
            ownAskTop = r.Top;
            ownAskWidth = r.Width;
            ownAskHeight = r.Height;
            ownAskVisible = true;
        }
        else ownAskVisible = false;
        if (bannerForm != null && bannerForm.Visible)
        {
            Rectangle r = bannerForm.Bounds;
            ownBannerLeft = r.Left;
            ownBannerTop = r.Top;
            ownBannerWidth = r.Width;
            ownBannerHeight = r.Height;
            ownBannerVisible = true;
        }
        else ownBannerVisible = false;
    }

    private static void MaybeTestPauseAfterCapture()
    {
        if (testPauseAfterCapture && !testPauseAfterCaptureDone)
        {
            testPauseAfterCaptureDone = true;
            RequestPause();
        }
    }

    private static IntPtr MouseHookProc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            int msg = wParam.ToInt32();
            bool injected = (info.flags & 0x03) != 0;
            if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN || msg == WM_XBUTTONDOWN)
            {
                lastMouseDownTick = NowMs();
                lastMouseDownInjected = injected;
            }
            if (injected) return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
            if (state == 2 && !IsOwnPoint(info.pt.X, info.pt.Y))
            {
                if (msg == WM_MOUSEMOVE)
                {
                    long now = NowMs();
                    if (lastMoveTick == 0 || now - lastMoveTick > 500)
                    {
                        moveStartX = info.pt.X;
                        moveStartY = info.pt.Y;
                    }
                    lastMoveTick = now;
                    double dx = info.pt.X - moveStartX;
                    double dy = info.pt.Y - moveStartY;
                    if (Math.Sqrt(dx * dx + dy * dy) >= 5.0) RequestPause();
                }
                else if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN || msg == WM_XBUTTONDOWN || msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL)
                {
                    RequestPause();
                }
            }
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    private static IntPtr KeyboardHookProc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            int msg = wParam.ToInt32();
            bool injected = (info.flags & 0x12) != 0;
            if (!injected && state == 2 && (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN || msg == WM_KEYUP || msg == WM_SYSKEYUP))
            {
                RequestPause();
            }
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    private static bool CheckDesktop()
    {
        IntPtr desk = OpenInputDesktop(0, false, 0x0001);
        if (desk == IntPtr.Zero) return false;
        try
        {
            StringBuilder name = new StringBuilder(256);
            int needed = 0;
            if (GetUserObjectInformation(desk, UOI_NAME, name, name.Capacity * 2, out needed))
            {
                if (!string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase)) return false;
            }
            return true;
        }
        finally
        {
            CloseDesktop(desk);
        }
    }

    private static void SendOne(INPUT input)
    {
        INPUT[] inputs = new INPUT[] { input };
        uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 1) throw new Exception("SendInput failed");
    }

    private static INPUT MouseInput(uint flags, int dx, int dy, uint data)
    {
        INPUT inp = new INPUT();
        inp.type = INPUT_MOUSE;
        inp.u.mi.dx = dx;
        inp.u.mi.dy = dy;
        inp.u.mi.mouseData = data;
        inp.u.mi.dwFlags = flags;
        inp.u.mi.time = 0;
        inp.u.mi.dwExtraInfo = IntPtr.Zero;
        return inp;
    }

    private static INPUT KeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki.wVk = vk;
        inp.u.ki.wScan = scan;
        inp.u.ki.dwFlags = flags;
        inp.u.ki.time = 0;
        inp.u.ki.dwExtraInfo = IntPtr.Zero;
        return inp;
    }

    private static void MoveMouseScreen(int x, int y)
    {
        if (cancelAction || state != 2) return;
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (vw < 2) vw = 2;
        if (vh < 2) vh = 2;
        int ax = (int)Math.Round((x - vx) * 65535.0 / (vw - 1));
        int ay = (int)Math.Round((y - vy) * 65535.0 / (vh - 1));
        SendOne(MouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay, 0));
    }

    private static void MouseButton(string button, bool down)
    {
        uint flag;
        int held;
        if (button == "right") { flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; held = 2; }
        else if (button == "middle") { flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; held = 3; }
        else { flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; held = 1; }
        lock (inputLock)
        {
            if (down && (cancelAction || state != 2)) return;
            SendOne(MouseInput(flag, 0, 0, 0));
            heldMouseButton = down ? held : (heldMouseButton == held ? 0 : heldMouseButton);
        }
    }

    private static void KeyDown(ushort vk)
    {
        lock (inputLock)
        {
            if (cancelAction || state != 2) return;
            SendOne(KeyInput(vk, 0, 0));
            heldKeys.Add(vk);
        }
    }

    private static void KeyUp(ushort vk)
    {
        lock (inputLock)
        {
            SendOne(KeyInput(vk, 0, KEYEVENTF_KEYUP));
            heldKeys.Remove(vk);
        }
    }

    private static void ReleaseHeldInputs()
    {
        List<ushort> keys;
        int mouse;
        lock (inputLock)
        {
            keys = new List<ushort>(heldKeys);
            heldKeys.Clear();
            mouse = heldMouseButton;
            heldMouseButton = 0;
        }
        for (int i = keys.Count - 1; i >= 0; i--)
        {
            try { SendOne(KeyInput(keys[i], 0, KEYEVENTF_KEYUP)); } catch (Exception) { }
        }
        if (mouse != 0)
        {
            uint up = mouse == 1 ? MOUSEEVENTF_LEFTUP : (mouse == 2 ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP);
            try { SendOne(MouseInput(up, 0, 0, 0)); } catch (Exception) { }
        }
    }

    private static ushort VkFor(string name)
    {
        string k = (name ?? "").ToLowerInvariant();
        if (k.Length == 1)
        {
            char c = k[0];
            if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
            if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
        }
        if (k.StartsWith("f") && k.Length >= 2)
        {
            int n;
            if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 24) return (ushort)(0x70 + n - 1);
        }
        switch (k)
        {
            case "ctrl": return 0x11;
            case "alt": return 0x12;
            case "shift": return 0x10;
            case "win": return 0x5B;
            case "enter": return 0x0D;
            case "tab": return 0x09;
            case "escape": return 0x1B;
            case "space": return 0x20;
            case "backspace": return 0x08;
            case "delete": return 0x2E;
            case "insert": return 0x2D;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": return 0x21;
            case "pagedown": return 0x22;
            case "up": return 0x26;
            case "down": return 0x28;
            case "left": return 0x25;
            case "right": return 0x27;
            case "capslock": return 0x14;
            case "numlock": return 0x90;
            case "scrolllock": return 0x91;
            case "printscreen": return 0x2C;
            case "pause": return 0x13;
            case "apps": return 0x5D;
            case "volumeup": return 0xAF;
            case "volumedown": return 0xAE;
            case "volumemute": return 0xAD;
            case "medianext": return 0xB0;
            case "mediaprev": return 0xB1;
            case "mediastop": return 0xB2;
            case "mediaplaypause": return 0xB3;
            case "minus": return 0xBD;
            case "equal": return 0xBB;
            case "comma": return 0xBC;
            case "period": return 0xBE;
            case "slash": return 0xBF;
            case "backslash": return 0xDC;
            case "semicolon": return 0xBA;
            case "quote": return 0xDE;
            case "backtick": return 0xC0;
            case "bracketleft": return 0xDB;
            case "bracketright": return 0xDD;
        }
        throw new Exception("unknown key: " + name);
    }

    private static List<string> KeyNamesFromAct(Dictionary<string, object> act)
    {
        List<string> names = new List<string>();
        object raw;
        if (!act.TryGetValue("keys", out raw) || raw == null) throw new Exception("key needs a combination");
        string single = raw as string;
        if (single != null)
        {
            string[] parts = single.Trim().ToLowerInvariant().Split('+');
            foreach (string part in parts)
            {
                string clean = part.Trim();
                if (clean.Length == 0) throw new Exception("invalid key combination");
                names.Add(clean);
            }
            return names;
        }
        object[] arr = raw as object[];
        if (arr != null)
        {
            foreach (object item in arr)
            {
                string s = Convert.ToString(item);
                if (!string.IsNullOrEmpty(s)) names.Add(s.ToLowerInvariant());
            }
            return names;
        }
        throw new Exception("key needs a combination");
    }

    private static void SendUnicodeChar(ushort code)
    {
        SendOne(KeyInput(0, code, KEYEVENTF_UNICODE));
        SendOne(KeyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
    }

    private static void WaitCancellable(int ms)
    {
        long end = NowMs() + ms;
        while (NowMs() < end)
        {
            if (cancelAction || state != 2) return;
            long left = end - NowMs();
            Thread.Sleep(left > 20 ? 20 : (int)Math.Max(1, left));
        }
    }

    private static void MapImagePoint(int ix, int iy, out Point screen)
    {
        if (lastImageWidth <= 0 || lastImageHeight <= 0 || lastScale <= 0)
            throw new Exception("take a look before sending input");
        Screen[] screens = Screen.AllScreens;
        if (lastMonitorIndex < 0 || lastMonitorIndex >= screens.Length || screens[lastMonitorIndex].Bounds != new Rectangle(lastCaptureLeft, lastCaptureTop, lastCaptureWidth, lastCaptureHeight))
            throw new Exception("the screens changed after the last picture; take a new look");
        if (ix < 0 || iy < 0 || ix >= lastImageWidth || iy >= lastImageHeight)
            throw new Exception("point is outside the last returned image");
        int sx = lastCaptureLeft + (int)Math.Round(ix / lastScale);
        int sy = lastCaptureTop + (int)Math.Round(iy / lastScale);
        if (sx < lastCaptureLeft || sy < lastCaptureTop || sx >= lastCaptureLeft + lastCaptureWidth || sy >= lastCaptureTop + lastCaptureHeight)
            throw new Exception("point is outside the screen");
        screen = new Point(sx, sy);
    }

    private static void RefuseOwnWindow(Point screen)
    {
        if (askForm != null && askForm.Visible && askForm.Bounds.Contains(screen)) throw new Exception("refusing to send input to Goblin's own screen window");
        if (bannerForm != null && bannerForm.Visible && bannerForm.Bounds.Contains(screen)) throw new Exception("refusing to send input to Goblin's own screen window");
        IntPtr target = WindowFromPoint(new POINT(screen.X, screen.Y));
        if (target != IntPtr.Zero)
        {
            uint pid = 0;
            GetWindowThreadProcessId(target, out pid);
            if (pid == (uint)Process.GetCurrentProcess().Id) throw new Exception("refusing to send input to Goblin's own screen window");
        }
    }

    private static List<string> ModifiersFromAct(Dictionary<string, object> act)
    {
        List<string> result = new List<string>();
        object raw;
        if (!act.TryGetValue("modifiers", out raw) || raw == null) return result;
        object[] arr = raw as object[];
        if (arr == null) return result;
        foreach (object item in arr)
        {
            string s = Convert.ToString(item);
            if (!string.IsNullOrEmpty(s)) result.Add(s.ToLowerInvariant());
        }
        return result;
    }

    private static void HoldModifiers(List<string> modifiers)
    {
        foreach (string m in modifiers) KeyDown(VkFor(m));
    }

    private static void ReleaseModifiers(List<string> modifiers)
    {
        for (int i = modifiers.Count - 1; i >= 0; i--)
        {
            try { KeyUp(VkFor(modifiers[i])); } catch (Exception) { }
        }
    }

    private static void HandleLook(string id, int monitor)
    {
        if (state == 3) { EmitError(id, "screen session is paused"); return; }
        if (state != 2) { EmitError(id, "screen session is not active"); return; }
        if (acting) { EmitError(id, "screen is busy"); return; }
        acting = true;
        cancelAction = false;
        Thread worker = new Thread(delegate() { RunLook(id, monitor); });
        worker.IsBackground = true;
        worker.Start();
    }

    private static void RunLook(string id, int monitor)
    {
        SetupThreadDpi();
        try
        {
            if (state == 3) throw new Exception("screen session is paused");
            if (state != 2) throw new Exception("screen session is not active");
            if (!CheckDesktop()) throw new Exception("the computer is locked or shows an administrator prompt");
            Dictionary<string, object> result = Capture(monitor);
            MaybeTestPauseAfterCapture();
            if (cancelAction || state != 2) return;
            result["type"] = "look_result";
            result["id"] = id;
            Emit(result);
        }
        catch (Exception ex)
        {
            if (!cancelAction && state == 2) EmitError(id, ex.Message);
        }
        finally
        {
            acting = false;
        }
    }

    private static void HandleAct(string id, Dictionary<string, object> act)
    {
        if (state == 3) { EmitError(id, "screen session is paused"); return; }
        if (state != 2) { EmitError(id, "screen session is not active"); return; }
        if (acting) { EmitError(id, "another input is in progress"); return; }
        acting = true;
        cancelAction = false;
        Thread worker = new Thread(delegate() { RunAct(id, act); });
        worker.IsBackground = true;
        worker.Start();
    }

    private static void RunAct(string id, Dictionary<string, object> act)
    {
        SetupThreadDpi();
        try
        {
            if (!CheckDesktop()) throw new Exception("the computer is locked or shows an administrator prompt");
            string action = GetString(act, "action");
            if (action == "click")
            {
                Point p;
                MapImagePoint(GetInt(act, "x", 0), GetInt(act, "y", 0), out p);
                RefuseOwnWindow(p);
                string button = GetString(act, "button") ?? "left";
                int count = GetInt(act, "count", 1);
                List<string> mods = ModifiersFromAct(act);
                HoldModifiers(mods);
                try
                {
                    MoveMouseScreen(p.X, p.Y);
                    for (int i = 0; i < count; i++)
                    {
                        if (cancelAction || state != 2) return;
                        MouseButton(button, true);
                        Thread.Sleep(20);
                        if (cancelAction || state != 2) return;
                        MouseButton(button, false);
                        if (i + 1 < count) Thread.Sleep(80);
                    }
                }
                finally { ReleaseModifiers(mods); }
            }
            else if (action == "move")
            {
                Point p;
                MapImagePoint(GetInt(act, "x", 0), GetInt(act, "y", 0), out p);
                MoveMouseScreen(p.X, p.Y);
            }
            else if (action == "drag")
            {
                Point from;
                Point to;
                MapImagePoint(GetInt(act, "from_x", 0), GetInt(act, "from_y", 0), out from);
                MapImagePoint(GetInt(act, "to_x", 0), GetInt(act, "to_y", 0), out to);
                RefuseOwnWindow(from);
                RefuseOwnWindow(to);
                string button = GetString(act, "button") ?? "left";
                List<string> mods = ModifiersFromAct(act);
                HoldModifiers(mods);
                try
                {
                    MoveMouseScreen(from.X, from.Y);
                    Thread.Sleep(40);
                    if (cancelAction || state != 2) return;
                    MouseButton(button, true);
                    int steps = 12;
                    for (int i = 1; i <= steps; i++)
                    {
                        if (cancelAction || state != 2) return;
                        int stepX = from.X + (int)Math.Round((to.X - from.X) * ((double)i / steps));
                        int stepY = from.Y + (int)Math.Round((to.Y - from.Y) * ((double)i / steps));
                        MoveMouseScreen(stepX, stepY);
                        Thread.Sleep(testDragStepMs);
                    }
                    if (cancelAction || state != 2) return;
                    MouseButton(button, false);
                    Thread.Sleep(20);
                }
                finally { ReleaseModifiers(mods); }
            }
            else if (action == "scroll")
            {
                Point p;
                MapImagePoint(GetInt(act, "x", 0), GetInt(act, "y", 0), out p);
                RefuseOwnWindow(p);
                MoveMouseScreen(p.X, p.Y);
                int dx = GetInt(act, "dx", 0);
                int dy = GetInt(act, "dy", 0);
                if (cancelAction || state != 2) return;
                if (dx != 0) SendOne(MouseInput(MOUSEEVENTF_HWHEEL, 0, 0, unchecked((uint)(dx * 120))));
                if (cancelAction || state != 2) return;
                if (dy != 0) SendOne(MouseInput(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)(dy * 120))));
            }
            else if (action == "type")
            {
                string text = GetString(act, "text") ?? "";
                if (text.Length > 10000) throw new Exception("text exceeds 10,000 characters");
                int count = 0;
                for (int i = 0; i < text.Length; i++)
                {
                    if (cancelAction || state != 2) return;
                    char c = text[i];
                    if (c == '\r')
                    {
                        if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                        KeyDown(0x0D);
                        KeyUp(0x0D);
                    }
                    else if (c == '\n')
                    {
                        KeyDown(0x0D);
                        KeyUp(0x0D);
                    }
                    else
                    {
                        SendUnicodeChar((ushort)c);
                    }
                    count++;
                    if (count % 40 == 0) Thread.Sleep(1);
                }
            }
            else if (action == "key")
            {
                List<string> names = KeyNamesFromAct(act);
                if (names.Count == 0) throw new Exception("key needs a combination");
                if (names.Count > 5) throw new Exception("too many keys in combination");
                List<ushort> vks = new List<ushort>();
                foreach (string name in names) vks.Add(VkFor(name));
                for (int i = 0; i < vks.Count - 1; i++) KeyDown(vks[i]);
                KeyDown(vks[vks.Count - 1]);
                KeyUp(vks[vks.Count - 1]);
                for (int i = vks.Count - 2; i >= 0; i--) KeyUp(vks[i]);
            }
            else if (action == "wait")
            {
                int ms = GetInt(act, "ms", 0);
                if (ms < 1 || ms > 10000) throw new Exception("wait must be 1 to 10,000 ms");
                WaitCancellable(ms);
                if (cancelAction || state != 2) return;
            }
            else
            {
                throw new Exception("unknown screen input action");
            }
            if (cancelAction || state != 2) return;
            WaitCancellable(500);
            if (cancelAction || state != 2) return;
            if (!CheckDesktop()) throw new Exception("the computer is locked or shows an administrator prompt");
            Dictionary<string, object> result = Capture(lastMonitorIndex < Screen.AllScreens.Length ? lastMonitorIndex : -1);
            MaybeTestPauseAfterCapture();
            if (cancelAction || state != 2) return;
            result["type"] = "act_result";
            result["id"] = id;
            Emit(result);
        }
        catch (Exception ex)
        {
            if (!cancelAction && state == 2) EmitError(id, ex.Message);
        }
        finally
        {
            ReleaseHeldInputs();
            acting = false;
        }
    }

    private static List<object> MonitorList(Screen[] screens)
    {
        List<object> list = new List<object>();
        for (int i = 0; i < screens.Length; i++)
        {
            Screen s = screens[i];
            Dictionary<string, object> m = new Dictionary<string, object>();
            m["index"] = i;
            m["left"] = s.Bounds.Left;
            m["top"] = s.Bounds.Top;
            m["width"] = s.Bounds.Width;
            m["height"] = s.Bounds.Height;
            m["primary"] = s.Primary;
            list.Add(m);
        }
        return list;
    }

    private static Dictionary<string, object> Capture(int monitor)
    {
        if (testLookDelayMs > 0) Thread.Sleep(testLookDelayMs);
        if (!CheckDesktop()) throw new Exception("the computer is locked or shows an administrator prompt");
        Screen[] screens = Screen.AllScreens;
        if (screens.Length == 0) throw new Exception("no screen is available");
        int index = monitor;
        if (index < 0)
        {
            index = 0;
            for (int i = 0; i < screens.Length; i++) if (screens[i].Primary) { index = i; break; }
        }
        if (index < 0 || index >= screens.Length) throw new Exception("monitor index is out of range");
        Screen screen = screens[index];
        Rectangle bounds = screen.Bounds;
        int srcW = bounds.Width;
        int srcH = bounds.Height;
        if (srcW <= 0 || srcH <= 0) throw new Exception("screen has no pixels");
        double scale = Math.Min(1.0, 1568.0 / Math.Max(srcW, srcH));
        int dstW = Math.Max(1, (int)Math.Round(srcW * scale));
        int dstH = Math.Max(1, (int)Math.Round(srcH * scale));
        using (Bitmap full = new Bitmap(srcW, srcH, PixelFormat.Format24bppRgb))
        {
            using (Graphics g = Graphics.FromImage(full))
            {
                g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(srcW, srcH), CopyPixelOperation.SourceCopy);
                try
                {
                    Cursor cursor = Cursor.Current;
                    Point pos = Cursor.Position;
                    cursor.Draw(g, new Rectangle(pos.X - bounds.Left, pos.Y - bounds.Top, cursor.Size.Width, cursor.Size.Height));
                }
                catch (Exception) { }
            }
            using (Bitmap scaled = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb))
            {
                using (Graphics g2 = Graphics.FromImage(scaled))
                {
                    g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g2.DrawImage(full, 0, 0, dstW, dstH);
                }
                using (MemoryStream ms = new MemoryStream())
                {
                    scaled.Save(ms, ImageFormat.Png);
                    byte[] bytes = ms.ToArray();
                    lastCaptureLeft = bounds.Left;
                    lastCaptureTop = bounds.Top;
                    lastCaptureWidth = srcW;
                    lastCaptureHeight = srcH;
                    lastImageWidth = dstW;
                    lastImageHeight = dstH;
                    lastScale = scale;
                    lastMonitorIndex = index;
                    Dictionary<string, object> size = new Dictionary<string, object>();
                    size["width"] = dstW;
                    size["height"] = dstH;
                    Dictionary<string, object> result = new Dictionary<string, object>();
                    result["png"] = Convert.ToBase64String(bytes);
                    result["size"] = size;
                    result["monitors"] = MonitorList(screens);
                    result["scale"] = scale;
                    return result;
                }
            }
        }
    }

    private static void Cleanup()
    {
        if (exiting) return;
        exiting = true;
        ReleaseHeldInputs();
        RemoveHooks();
        try { Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged; } catch (Exception) { }
        if (askForm != null) { try { askForm.Dispose(); } catch (Exception) { } askForm = null; }
        if (bannerForm != null) { try { bannerForm.Hide(); bannerForm.Dispose(); } catch (Exception) { } bannerForm = null; }
        if (pumpTimer != null) { try { pumpTimer.Stop(); pumpTimer.Dispose(); } catch (Exception) { } pumpTimer = null; }
        UpdateOwnBounds();
        state = 4;
    }

    private static void ShowBanner(bool paused)
    {
        if (bannerForm == null)
        {
            bannerForm = new BannerForm();
            bannerForm.ApplyScale(PrimaryDpiScale());
            bannerForm.StopClicked += delegate { if (UserMouseClick()) { EndSession("stopped"); } };
            bannerForm.ContinueClicked += delegate { if (UserMouseClick()) Resume(); };
        }
        bannerForm.SetPaused(paused);
        bannerForm.PlaceTopCenter();
        if (!bannerForm.Visible) bannerForm.Show();
        bannerForm.ReassertTopMost();
        lastBannerTopMs = NowMs();
        UpdateOwnBounds();
    }

    private class NoActivateForm : Form
    {
        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
                return cp;
            }
        }
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE) { m.Result = new IntPtr(MA_NOACTIVATE); return; }
            base.WndProc(ref m);
        }
    }

    private class AskForm : Form
    {
        public event EventHandler AllowClicked;
        public event EventHandler DenyClicked;
        private Button allowButton;
        private Button denyButton;
        private System.Windows.Forms.Timer allowTimer;

        public AskForm(string handName, string reason)
        {
            float scale = PrimaryDpiScale();
            AutoScaleMode = AutoScaleMode.None;
            Text = "Goblin wants to use your screen";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            MaximizeBox = false;
            MinimizeBox = false;
            KeyPreview = true;
            ClientSize = new Size(GoblinScreenHelper.ScalePx(scale, 460), GoblinScreenHelper.ScalePx(scale, 180));
            Label title = new Label();
            title.Text = "Goblin wants to use your screen";
            title.Font = new Font(title.Font, FontStyle.Bold);
            title.SetBounds(GoblinScreenHelper.ScalePx(scale, 16), GoblinScreenHelper.ScalePx(scale, 14), GoblinScreenHelper.ScalePx(scale, 428), GoblinScreenHelper.ScalePx(scale, 24));
            Label hand = new Label();
            hand.Text = "Computer: " + handName;
            hand.SetBounds(GoblinScreenHelper.ScalePx(scale, 16), GoblinScreenHelper.ScalePx(scale, 44), GoblinScreenHelper.ScalePx(scale, 428), GoblinScreenHelper.ScalePx(scale, 22));
            Label reasonLabel = new Label();
            reasonLabel.Text = "Reason: \"" + reason + "\"";
            reasonLabel.SetBounds(GoblinScreenHelper.ScalePx(scale, 16), GoblinScreenHelper.ScalePx(scale, 70), GoblinScreenHelper.ScalePx(scale, 428), GoblinScreenHelper.ScalePx(scale, 44));
            reasonLabel.AutoEllipsis = true;
            allowButton = new Button();
            allowButton.Text = "Allow";
            allowButton.SetBounds(GoblinScreenHelper.ScalePx(scale, 260), GoblinScreenHelper.ScalePx(scale, 132), GoblinScreenHelper.ScalePx(scale, 88), GoblinScreenHelper.ScalePx(scale, 32));
            allowButton.Enabled = false;
            allowButton.TabStop = false;
            allowButton.Click += delegate { EventHandler h = AllowClicked; if (h != null) h(this, EventArgs.Empty); };
            denyButton = new Button();
            denyButton.Text = "Don't allow";
            denyButton.SetBounds(GoblinScreenHelper.ScalePx(scale, 356), GoblinScreenHelper.ScalePx(scale, 132), GoblinScreenHelper.ScalePx(scale, 88), GoblinScreenHelper.ScalePx(scale, 32));
            denyButton.TabStop = false;
            denyButton.Click += delegate { EventHandler h = DenyClicked; if (h != null) h(this, EventArgs.Empty); };
            Controls.Add(title);
            Controls.Add(hand);
            Controls.Add(reasonLabel);
            Controls.Add(allowButton);
            Controls.Add(denyButton);
            KeyDown += delegate(object sender, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Enter || e.KeyCode == Keys.Space)
                {
                    e.Handled = true;
                    e.SuppressKeyPress = true;
                }
            };
            allowTimer = new System.Windows.Forms.Timer();
            allowTimer.Interval = 1000;
            allowTimer.Tick += delegate
            {
                allowTimer.Stop();
                allowTimer.Dispose();
                if (state == 1 && allowButton != null)
                {
                    allowButton.Enabled = true;
                }
            };
            allowTimer.Start();
            PlaceOnPrimary();
        }

        public void PlaceOnPrimary()
        {
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(area.Left + (area.Width - Width) / 2, area.Top + (area.Height - Height) / 2);
        }
    }

    private class BannerForm : NoActivateForm
    {
        public event EventHandler StopClicked;
        public event EventHandler ContinueClicked;
        private Label label;
        private Button stopButton;
        private Button continueButton;

        public BannerForm()
        {
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            BackColor = Color.FromArgb(24, 32, 48);
            ForeColor = Color.White;
            label = new Label();
            label.ForeColor = Color.White;
            label.TextAlign = ContentAlignment.MiddleCenter;
            continueButton = new Button();
            continueButton.Text = "Continue";
            continueButton.TabStop = false;
            continueButton.Click += delegate { EventHandler h = ContinueClicked; if (h != null) h(this, EventArgs.Empty); };
            stopButton = new Button();
            stopButton.Text = "Stop";
            stopButton.TabStop = false;
            stopButton.Click += delegate { EventHandler h = StopClicked; if (h != null) h(this, EventArgs.Empty); };
            Controls.Add(label);
            Controls.Add(continueButton);
            Controls.Add(stopButton);
            ApplyScale(1f);
            SetPaused(false);
        }

        public void ApplyScale(float scale)
        {
            Width = GoblinScreenHelper.ScalePx(scale, 430);
            Height = GoblinScreenHelper.ScalePx(scale, 34);
            label.SetBounds(GoblinScreenHelper.ScalePx(scale, 8), 0, GoblinScreenHelper.ScalePx(scale, 265), GoblinScreenHelper.ScalePx(scale, 34));
            continueButton.SetBounds(GoblinScreenHelper.ScalePx(scale, 276), GoblinScreenHelper.ScalePx(scale, 4), GoblinScreenHelper.ScalePx(scale, 74), GoblinScreenHelper.ScalePx(scale, 26));
            stopButton.SetBounds(GoblinScreenHelper.ScalePx(scale, 354), GoblinScreenHelper.ScalePx(scale, 4), GoblinScreenHelper.ScalePx(scale, 68), GoblinScreenHelper.ScalePx(scale, 26));
        }

        public void SetPaused(bool paused)
        {
            if (paused)
            {
                label.Text = "Paused. You are using this computer.";
                continueButton.Visible = true;
            }
            else
            {
                label.Text = "Goblin is using this computer";
                continueButton.Visible = false;
            }
        }

        public void PlaceTopCenter()
        {
            Screen primary = Screen.PrimaryScreen;
            Rectangle bounds = primary.Bounds;
            Location = new Point(bounds.Left + (bounds.Width - Width) / 2, bounds.Top);
        }

        public void ReassertTopMost()
        {
            if (!Visible) return;
            try { SetWindowPos(Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER); } catch (Exception) { }
        }
    }
}
'@
try {
    Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll') -IgnoreWarnings
} catch {
    $err = @{ type = 'error'; message = 'screen helper could not compile: ' + $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($err)
    [Console]::Out.Flush()
    exit 1
}
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[GoblinScreenHelper]::Run()
`;
