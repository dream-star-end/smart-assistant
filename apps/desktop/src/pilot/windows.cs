// Windows PowerShell 5.1 / .NET Framework. This process owns the UIA references;
// only opaque IDs and bounded, visible control descriptions cross the pipe.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

public static partial class PilotWindows {
    public sealed class Request {
        public string op { get; set; }
        public double threshold { get; set; }
        public bool descending { get; set; }
        public int seq { get; set; }
        public int excludePid { get; set; }
        public string type { get; set; }
        public string windowId { get; set; }
        public string id { get; set; }
        public string targetId { get; set; }
        public string text { get; set; }
        public int[] keys { get; set; }
        public int? x { get; set; }
        public int? y { get; set; }
        public int toX { get; set; }
        public int toY { get; set; }
        public int ticks { get; set; }
    }

    sealed class Failure : Exception { public Failure(string reason) : base(reason) {} }
    static volatile bool stopped;
    static readonly Dictionary<string, IntPtr> windows = new Dictionary<string, IntPtr>();
    static readonly Dictionary<string, AutomationElement> controls = new Dictionary<string, AutomationElement>();
    static string observed;

    delegate bool Visitor(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int flag, out int value, int length);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
    [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("dwmapi.dll", EntryPoint="DwmGetWindowAttribute")] static extern int DwmFrame(IntPtr hwnd, int flag, out Rect value, int length);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect bounds);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);

    [StructLayout(LayoutKind.Sequential)] struct Point { public int X,Y; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left,Top,Right,Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MouseData { public int X,Y,Wheel; public uint Flags,Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] struct Keyboard { public ushort Key,Scan; public uint Flags,Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)] struct Data {
        [FieldOffset(0)] public MouseData Mouse;
        [FieldOffset(0)] public Keyboard Keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Kind; public Data Data; }

    static string WindowId(IntPtr hwnd, int excluded) {
        int pid;
        if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd) ||
            GetWindowThreadProcessId(hwnd, out pid) == 0 || pid == excluded || pid == 0) return null;
        return pid + ":" + hwnd.ToInt64();
    }

    static object Describe(IntPtr hwnd, string id) {
        var title = new StringBuilder(201);
        GetWindowText(hwnd, title, title.Capacity);
        string app = "";
        int pid;
        GetWindowThreadProcessId(hwnd, out pid);
        try { using (var p = Process.GetProcessById(pid)) app = p.ProcessName; }
        catch (ArgumentException) { /* The window closed during enumeration. */ }
        catch (InvalidOperationException) {}
        catch (System.ComponentModel.Win32Exception) { /* A protected process may not have a readable name. */ }
        Rect r;
        if (DwmFrame(hwnd, 9, out r, Marshal.SizeOf(typeof(Rect))) != 0) GetWindowRect(hwnd, out r);
        return new { id = id, title = title.ToString(), app = app,
            bounds = new { x = r.Left, y = r.Top, width = r.Right-r.Left, height = r.Bottom-r.Top } };
    }

    static readonly ControlType[] Roles = {
        ControlType.Button, ControlType.CheckBox, ControlType.RadioButton, ControlType.Hyperlink,
        ControlType.Edit, ControlType.ComboBox, ControlType.MenuItem, ControlType.SplitButton,
        ControlType.TabItem, ControlType.TreeItem, ControlType.ListItem, ControlType.HeaderItem
    };
    static string ElementId(AutomationElement el) {
        return String.Join(".", el.GetRuntimeId());
    }

    // Fetch properties together rather than doing a separate COM round trip per
    // field. Do not ask for values, document text, or password field contents.
    static bool protectedInput;
    static List<object> ReadControls(IntPtr hwnd, Request req) {
        var result = new List<object>();
        var root = AutomationElement.FromHandle(hwnd);
        if (root == null) return result;
        protectedInput = root.FindFirst(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.IsPasswordProperty, true),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false))) != null;
        var roles = Array.ConvertAll<ControlType, Condition>(Roles,
            role => new PropertyCondition(AutomationElement.ControlTypeProperty, role));
        var filter = new AndCondition(new OrCondition(roles),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false),
            new PropertyCondition(AutomationElement.IsPasswordProperty, false));
        var cache = new CacheRequest();
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.ControlTypeProperty);
        cache.Add(AutomationElement.BoundingRectangleProperty);
        cache.Add(AutomationElement.ProcessIdProperty);
        cache.Add(AutomationElement.IsEnabledProperty);
        cache.Add(AutomationElement.HasKeyboardFocusProperty);
        cache.Add(TogglePattern.ToggleStateProperty);
        cache.Add(SelectionItemPattern.IsSelectedProperty);
        using (cache.Activate()) {
            foreach (AutomationElement el in root.FindAll(TreeScope.Descendants, filter)) {
                if (stopped || result.Count >= 200) break;
                try {
                    var c = el.Cached;
                    var r = c.BoundingRectangle;
                    if (c.ProcessId == req.excludePid || r.IsEmpty || r.Width < 1 || r.Height < 1 ||
                        String.IsNullOrWhiteSpace(c.Name) || c.Name.Length > 160) continue;
                    var id = ElementId(el);
                    if (controls.ContainsKey(id)) continue;
                    controls.Add(id, el);
                    var toggle = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                    var selection = el.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                    bool? toggled = null;
                    if (toggle is ToggleState && (ToggleState)toggle != ToggleState.Indeterminate)
                        toggled = (ToggleState)toggle == ToggleState.On;
                    result.Add(new { id = id, name = c.Name.Trim(), enabled = c.IsEnabled, focused = c.HasKeyboardFocus,
                        @checked = toggled, selected = selection is bool ? (bool?)selection : null,
                        role = c.ControlType.ProgrammaticName.Substring("ControlType.".Length).ToLowerInvariant(),
                        x = (int)Math.Round(r.X), y = (int)Math.Round(r.Y),
                        width = (int)Math.Round(r.Width), height = (int)Math.Round(r.Height) });
                } catch (ElementNotAvailableException) { /* Already removed from the view. */ }
            }
        }
        return result;
    }

    static object Observe(Request req) {
        var hwnd = GetForegroundWindow();
        var id = WindowId(hwnd, req.excludePid);
        if (id == null) throw new Failure("PILOT_NO_TARGET");
        observed = null;
        controls.Clear();
        windows.Clear();
        windows[id] = hwnd;
        var list = new List<object>();
        EnumWindows(delegate(IntPtr w, IntPtr param) {
            var key = WindowId(w, req.excludePid);
            if (key == null) return true;
            int cloaked;
            if (DwmGetWindowAttribute(w, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
            var caption = new StringBuilder(2);
            if (GetWindowText(w, caption, 2) == 0 && w != hwnd) return true;
            windows[key] = w;
            list.Add(Describe(w, key));
            return !stopped && list.Count < 80;
        }, IntPtr.Zero);
        var window = Describe(hwnd, id);
        List<object> entries;
        protectedInput = true;
        try { entries = ReadControls(hwnd, req); }
        catch (ElementNotAvailableException) { throw new Failure("PILOT_WINDOW_CHANGED"); }
        catch (COMException) { controls.Clear(); entries = new List<object>(); }
        catch (InvalidOperationException) { controls.Clear(); entries = new List<object>(); }
        catch (NotSupportedException) { controls.Clear(); entries = new List<object>(); }
        if (stopped || WindowId(GetForegroundWindow(), req.excludePid) != id)
            throw new Failure("PILOT_WINDOW_CHANGED");
        observed = id;
        LastInput input = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
        uint? activity = GetLastInputInfo(ref input) ? (uint?)input.Time : null;
        return new { window = window, controls = entries, windows = list, activity = activity,
            protectedInput = protectedInput, partial = entries.Count == 0 || entries.Count >= 200 || list.Count >= 80 };
    }

    static IntPtr Front(Request req) {
        var hwnd = GetForegroundWindow();
        if (stopped || observed == null || req.windowId != observed || WindowId(hwnd, req.excludePid) != observed)
            throw new Failure("PILOT_WINDOW_CHANGED");
        return hwnd;
    }

    static void Focus(Request req) {
        IntPtr window;
        if (req.id == null || !windows.TryGetValue(req.id, out window) || WindowId(window, req.excludePid) != req.id)
            throw new Failure("PILOT_INVALID_WINDOW");
        if (IsIconic(window)) ShowWindowAsync(window, 9);
        if (stopped) throw new Failure("PILOT_WINDOW_CHANGED");
        SetForegroundWindow(window);
        for (int i = 0; i < 25 && !stopped; i++) {
            if (GetForegroundWindow() == window && !IsIconic(window)) return;
            Thread.Sleep(12);
        }
        throw new Failure("PILOT_FOCUS_FAILED");
    }

    static Input Mouse(uint flags, int wheel = 0) {
        return new Input { Data = new Data { Mouse = new MouseData { Flags = flags, Wheel = wheel } } };
    }

    static Input Key(int vk, bool release, ushort scan = 0) {
        uint flags = release ? 2u : 0u;
        if (vk == 0) flags |= 4; // KEYEVENTF_UNICODE; no clipboard round trip
        else if ((vk >= 33 && vk <= 40) || vk == 45 || vk == 46) flags |= 1; // extended
        return new Input { Kind = 1, Data = new Data {
            Keyboard = new Keyboard { Key = (ushort)vk, Scan = scan, Flags = flags }
        } };
    }

    static void Emit(params Input[] inputs) {
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) != inputs.Length)
            throw new Failure("PILOT_INPUT_REJECTED");
    }

    static void TypeOrPress(Request req) {
        var focus = AutomationElement.FocusedElement;
        if (focus == null || focus.Current.IsPassword || focus.Current.ProcessId == req.excludePid)
            throw new Failure("PILOT_PRIVATE_INPUT");
        Front(req);
        foreach (int modifier in new int[] { 16, 17, 18, 91, 92 }) {
            if (GetAsyncKeyState(modifier) < 0) throw new Failure("PILOT_USER_INPUT");
        }
        if (req.type == "key") {
            var events = new List<Input>();
            foreach (int vk in req.keys) events.Add(Key(vk, false));
            for (int i = req.keys.Length - 1; i >= 0; i--) events.Add(Key(req.keys[i], true));
            Emit(events.ToArray());
            return;
        }
        var text = req.text.Replace("\r\n", "\n").Replace('\r', '\n');
        for (int i = 0; i < text.Length; i++) {
            Front(req);
            char c = text[i];
            if (Char.IsSurrogatePair(text, i)) {
                char next = text[++i];
                Emit(Key(0, false, c), Key(0, true, c), Key(0, false, next), Key(0, true, next));
            } else {
                int vk = c == '\n' ? 13 : c == '\t' ? 9 : 0;
                Emit(Key(vk, false, vk == 0 ? c : (ushort)0), Key(vk, true, vk == 0 ? c : (ushort)0));
            }
            // A Tab or Return may have moved focus. Never type the remainder into another field.
            if ((c == '\n' || c == '\t' || i % 16 == 15) && i + 1 < text.Length) {
                Thread.Sleep(8);
                var current = AutomationElement.FocusedElement;
                if (current == null || current.Current.IsPassword || !Automation.Compare(current, focus))
                    throw new Failure("PILOT_TARGET_CHANGED");
            }
        }
    }

    static void Hit(IntPtr window, Point point) {
        if (GetAncestor(WindowFromPoint(point), 2) != window) throw new Failure("PILOT_TARGET_CHANGED");
    }

    static void Pointer(Request req, IntPtr hwnd) {
        Point p;
        if (req.targetId != null) {
            AutomationElement element;
            if (!controls.TryGetValue(req.targetId, out element)) throw new Failure("PILOT_TARGET_CHANGED");
            var current = element.Current;
            if (current.IsPassword || current.IsOffscreen || !current.IsEnabled ||
                current.Name != element.Cached.Name || current.ControlType != element.Cached.ControlType ||
                current.BoundingRectangle != element.Cached.BoundingRectangle || ElementId(element) != req.targetId)
                throw new Failure("PILOT_TARGET_CHANGED");
            var rect = current.BoundingRectangle;
            p = new Point { X = (int)(rect.X + rect.Width / 2), Y = (int)(rect.Y + rect.Height / 2) };
            object invoke;
            if (req.type == "click" && element.TryGetCurrentPattern(InvokePattern.Pattern, out invoke)) {
                // Semantic click without stealing the user's cursor.
                Front(req);
                ((InvokePattern)invoke).Invoke();
                return;
            }
        } else if (req.x.HasValue && req.y.HasValue) {
            p = new Point { X = req.x.Value, Y = req.y.Value };
        } else {
            Rect r;
            if (req.type != "scroll" || !GetWindowRect(hwnd, out r)) throw new Failure("PILOT_INVALID_POINT");
            if (!GetCursorPos(out p) || GetAncestor(WindowFromPoint(p), 2) != hwnd)
                p = new Point { X = (r.Left + r.Right) / 2, Y = (r.Top + r.Bottom) / 2 };
        }
        Front(req);
        Hit(hwnd, p);
        if (!SetCursorPos(p.X, p.Y)) throw new Failure("PILOT_INPUT_REJECTED");
        if (req.type == "move") return;
        Point actual;
        if (!GetCursorPos(out actual) || actual.X != p.X || actual.Y != p.Y)
            throw new Failure("PILOT_USER_INPUT");
        Hit(Front(req), p);
        switch (req.type) {
            case "click": Emit(Mouse(2), Mouse(4)); break;
            case "doubleClick": Emit(Mouse(2), Mouse(4), Mouse(2), Mouse(4)); break;
            case "scroll": Emit(Mouse(0x800, req.ticks * 120)); break;
            case "drag":
                Hit(hwnd, new Point { X = req.toX, Y = req.toY });
                Emit(Mouse(2));
                try {
                    for (int i = 1; i <= 12; i++) {
                        Thread.Sleep(12);
                        Front(req);
                        if (!SetCursorPos(p.X + (req.toX - p.X) * i / 12, p.Y + (req.toY - p.Y) * i / 12))
                            throw new Failure("PILOT_INPUT_REJECTED");
                    }
                } finally { Emit(Mouse(4)); }
                break;
            default: throw new Failure("PILOT_INVALID_ACTION");
        }
    }

    static object Act(Request req) {
        if (req.type == "restore") {
            int pid;
            // Restore only our own bar's focus, never interrupt the user's app switch.
            if (stopped || observed == null || observed != req.id ||
                GetWindowThreadProcessId(GetForegroundWindow(), out pid) == 0 || pid != req.excludePid)
                return new { ok = false };
            Focus(req);
            return new { ok = true };
        }
        var hwnd = Front(req);
        if (req.type == "excel") return Excel(req, hwnd);
        if (req.type == "focus") Focus(req);
        else if (req.type == "type" || req.type == "key") TypeOrPress(req);
        else Pointer(req, hwnd);
        return new { ok = true };
    }

    public static void Run() {
        // PowerShell hosts this method on an MTA thread; all UIA objects stay
        // here. A separate reader can signal EOF even during drag or typing.
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // PER_MONITOR_AWARE_V2
        var requests = new BlockingCollection<string>(1);
        var reader = new Thread(delegate() {
            try {
                string raw;
                while ((raw = Console.ReadLine()) != null) requests.Add(raw);
            } catch (System.IO.IOException) { /* Parent has gone away. */ }
            finally { stopped = true; requests.CompleteAdding(); }
        });
        reader.IsBackground = true;
        reader.Start();
        var json = new JavaScriptSerializer();
        foreach (var line in requests.GetConsumingEnumerable()) {
            if (stopped) return;
            Request req = json.Deserialize<Request>(line);
            object response;
            try {
                object result = req.type == "observe" ? Observe(req) : Act(req);
                response = new { seq = req.seq, result = result };
            } catch (ExcelFailure error) {
                response = new { seq = req.seq, error = "PILOT_EXCEL_FAILED", message = error.Message };
            } catch (Failure error) {
                response = new { seq = req.seq, error = error.Message };
            } catch (ElementNotAvailableException) {
                response = new { seq = req.seq, error = "PILOT_TARGET_CHANGED" };
            } catch (Exception) {
                response = new { seq = req.seq, error = "PILOT_WINDOWS_FAILED" };
            }
            Console.WriteLine(json.Serialize(response));
        }
    }
}
