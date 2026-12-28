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
        public bool verifyInput { get; set; }
        public int[] keys { get; set; }
        public int? x { get; set; }
        public int? y { get; set; }
        public int toX { get; set; }
        public int toY { get; set; }
        public int ticks { get; set; }
    }

    sealed class Failure : Exception { public Failure(string reason) : base(reason) {} }
    static volatile bool stopped;
    static volatile int activeSeq;
    static volatile int cancelSeq;
    static bool Cancelled() {
        int current = activeSeq;
        return stopped || (current > 0 && cancelSeq >= current);
    }
    static readonly Dictionary<string, IntPtr> windows = new Dictionary<string, IntPtr>();
    // Independent of the observed controls/window used by act and restore.
    static readonly Dictionary<string, ListedWindow> discovered = new Dictionary<string, ListedWindow>();
    sealed class ListedWindow { public IntPtr Handle; public string Title; }
    static readonly Dictionary<string, AutomationElement> controls = new Dictionary<string, AutomationElement>();
    static string observed;

    delegate bool Visitor(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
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

    static string Caption(IntPtr hwnd) {
        var title = new StringBuilder(201);
        GetWindowText(hwnd, title, title.Capacity);
        return title.ToString();
    }

    static bool Cloaked(IntPtr hwnd) {
        int cloaked;
        return DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0;
    }

    static object Describe(IntPtr hwnd, string id, string title = null, bool listing = false) {
        string app = "";
        int pid;
        GetWindowThreadProcessId(hwnd, out pid);
        try { using (var p = Process.GetProcessById(pid)) app = p.ProcessName; }
        catch (ArgumentException) { /* The window closed during enumeration. */ }
        catch (InvalidOperationException) {}
        catch (System.ComponentModel.Win32Exception) { /* A protected process may not have a readable name. */ }
        Rect r;
        if (DwmFrame(hwnd, 9, out r, Marshal.SizeOf(typeof(Rect))) != 0) GetWindowRect(hwnd, out r);
        if (listing && (String.IsNullOrWhiteSpace(app) || r.Right <= r.Left || r.Bottom <= r.Top)) return null;
        return new { id = id, title = title ?? Caption(hwnd), app = app,
            bounds = new { x = r.Left, y = r.Top, width = r.Right-r.Left, height = r.Bottom-r.Top } };
    }

    const int MaxControls = 200;
    const int MaxVisitedNodes = 500;
    const int ReadBudgetMs = 1500;

    static readonly ControlType[] Roles = {
        ControlType.Button, ControlType.CheckBox, ControlType.RadioButton, ControlType.Hyperlink,
        ControlType.Edit, ControlType.ComboBox, ControlType.MenuItem, ControlType.SplitButton,
        ControlType.TabItem, ControlType.TreeItem, ControlType.ListItem, ControlType.HeaderItem
    };
    static readonly HashSet<int> RoleIds = BuildRoleIds();
    static readonly HashSet<int> LeafSkipIds = new HashSet<int> {
        ControlType.Text.Id, ControlType.Image.Id, ControlType.ScrollBar.Id, ControlType.Separator.Id
    };
    static HashSet<int> BuildRoleIds() {
        var set = new HashSet<int>();
        foreach (var role in Roles) set.Add(role.Id);
        return set;
    }
    static string ElementId(AutomationElement el) {
        return String.Join(".", el.GetRuntimeId());
    }

    // Fetch properties per walked node with a single CacheRequest and bounded BFS.
    // Never run unbounded FindAll(Descendants) across huge Electron/Office UIA trees.
    static bool protectedInput;
    static List<object> ReadControls(IntPtr hwnd, Request req, out bool truncated) {
        var result = new List<object>();
        truncated = false;
        var root = AutomationElement.FromHandle(hwnd);
        if (root == null) {
            protectedInput = false;
            return result;
        }
        bool sawPassword = false;
        int windowPid;
        GetWindowThreadProcessId(hwnd, out windowPid);
        try {
            var focused = AutomationElement.FocusedElement;
            if (focused != null) {
                var fc = focused.Current;
                if (fc.IsPassword && fc.ProcessId == windowPid && fc.ProcessId != req.excludePid)
                    sawPassword = true;
            }
        } catch (ElementNotAvailableException) { /* Focus changed during check. */ }
        catch (COMException) { /* Provider rejected focus query. */ }
        catch (InvalidOperationException) { /* Transient focus state. */ }
        catch (NotSupportedException) { /* Provider omits focus support. */ }

        var cache = new CacheRequest();
        cache.TreeScope = TreeScope.Element;
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.ControlTypeProperty);
        cache.Add(AutomationElement.BoundingRectangleProperty);
        cache.Add(AutomationElement.ProcessIdProperty);
        cache.Add(AutomationElement.IsEnabledProperty);
        cache.Add(AutomationElement.IsOffscreenProperty);
        cache.Add(AutomationElement.IsPasswordProperty);
        cache.Add(AutomationElement.HasKeyboardFocusProperty);
        cache.Add(TogglePattern.ToggleStateProperty);
        cache.Add(SelectionItemPattern.IsSelectedProperty);

        var walker = TreeWalker.ControlViewWalker;
        var queue = new Queue<AutomationElement>();
        queue.Enqueue(root);
        var watch = Stopwatch.StartNew();
        int visited = 0;

        while (queue.Count > 0) {
            if (Cancelled()) throw new Failure("PILOT_CANCELLED");
            if (visited >= MaxVisitedNodes || watch.ElapsedMilliseconds >= ReadBudgetMs || result.Count >= MaxControls) {
                truncated = true;
                break;
            }
            var parent = queue.Dequeue();
            AutomationElement child;
            try { child = walker.GetFirstChild(parent, cache); }
            catch (ElementNotAvailableException) { continue; }
            catch (COMException) { continue; }
            catch (InvalidOperationException) { continue; }
            while (child != null) {
                if (Cancelled()) throw new Failure("PILOT_CANCELLED");
                visited++;
                if (visited > MaxVisitedNodes || watch.ElapsedMilliseconds >= ReadBudgetMs) {
                    truncated = true;
                    break;
                }
                try {
                    var c = child.Cached;
                    if (c.ProcessId != req.excludePid && !c.IsOffscreen) {
                        if (c.IsPassword) {
                            sawPassword = true;
                        } else {
                            int typeId = c.ControlType.Id;
                            if (RoleIds.Contains(typeId)) {
                                if (result.Count < MaxControls) {
                                    var r = c.BoundingRectangle;
                                    if (!r.IsEmpty && r.Width >= 1 && r.Height >= 1 &&
                                        !String.IsNullOrWhiteSpace(c.Name) && c.Name.Length <= 160) {
                                        var id = ElementId(child);
                                        if (!controls.ContainsKey(id)) {
                                            controls.Add(id, child);
                                            var toggle = child.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                                            var selection = child.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                                            bool? toggled = null;
                                            if (toggle is ToggleState && (ToggleState)toggle != ToggleState.Indeterminate)
                                                toggled = (ToggleState)toggle == ToggleState.On;
                                            result.Add(new { id = id, name = c.Name.Trim(), enabled = c.IsEnabled, focused = c.HasKeyboardFocus,
                                                @checked = toggled, selected = selection is bool ? (bool?)selection : null,
                                                role = c.ControlType.ProgrammaticName.Substring("ControlType.".Length).ToLowerInvariant(),
                                                x = (int)Math.Round(r.X), y = (int)Math.Round(r.Y),
                                                width = (int)Math.Round(r.Width), height = (int)Math.Round(r.Height) });
                                        }
                                    }
                                } else {
                                    truncated = true;
                                }
                            }
                            if (!LeafSkipIds.Contains(typeId) && queue.Count + visited < MaxVisitedNodes) {
                                queue.Enqueue(child);
                            }
                        }
                    }
                } catch (ElementNotAvailableException) { /* Already removed from the view. */ }
                catch (COMException) { /* Transient UIA node failure. */ }
                catch (InvalidOperationException) { /* Provider invalidated node during traversal. */ }
                if (result.Count >= MaxControls) {
                    truncated = true;
                    break;
                }
                try { child = walker.GetNextSibling(child, cache); }
                catch (ElementNotAvailableException) { break; }
                catch (COMException) { break; }
                catch (InvalidOperationException) { break; }
            }
            if (truncated) break;
        }
        if (queue.Count > 0) truncated = true;
        protectedInput = sawPassword;
        return result;
    }

    static List<object> Enumerate(Request req, IntPtr hwnd) {
        var listing = hwnd == IntPtr.Zero;
        var shell = GetShellWindow();
        if (listing) discovered.Clear();
        var list = new List<object>();
        EnumWindows(delegate(IntPtr w, IntPtr param) {
            if (Cancelled()) return false;
            var key = WindowId(w, req.excludePid);
            if (key == null || Cloaked(w) || (listing && w == shell)) return true;
            var title = Caption(w);
            if (String.IsNullOrWhiteSpace(title) && w != hwnd) return true;
            var row = Describe(w, key, title, listing);
            if (row == null || WindowId(w, req.excludePid) != key) return true;
            if (listing) discovered[key] = new ListedWindow { Handle = w, Title = title };
            else windows[key] = w;
            list.Add(row);
            return !Cancelled() && list.Count < 80;
        }, IntPtr.Zero);
        if (Cancelled()) throw new Failure("PILOT_CANCELLED");
        return list;
    }

    static object Observe(Request req) {
        var hwnd = GetForegroundWindow();
        var id = WindowId(hwnd, req.excludePid);
        if (id == null) throw new Failure("PILOT_NO_TARGET");
        observed = null;
        controls.Clear();
        windows.Clear();
        windows[id] = hwnd;
        var list = Enumerate(req, hwnd);
        var window = Describe(hwnd, id);
        List<object> entries;
        bool truncated = false;
        protectedInput = true;
        try { entries = ReadControls(hwnd, req, out truncated); }
        catch (Failure) { throw; }
        catch (ElementNotAvailableException) { throw new Failure("PILOT_WINDOW_CHANGED"); }
        catch (COMException) { controls.Clear(); entries = new List<object>(); }
        catch (InvalidOperationException) { controls.Clear(); entries = new List<object>(); }
        catch (NotSupportedException) { controls.Clear(); entries = new List<object>(); }
        if (Cancelled()) throw new Failure("PILOT_CANCELLED");
        if (WindowId(GetForegroundWindow(), req.excludePid) != id)
            throw new Failure("PILOT_WINDOW_CHANGED");
        observed = id;
        LastInput input = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
        uint? activity = GetLastInputInfo(ref input) ? (uint?)input.Time : null;
        return new { window = window, controls = entries, windows = list, activity = activity,
            protectedInput = protectedInput, partial = truncated || entries.Count == 0 || entries.Count >= MaxControls || list.Count >= 80 };
    }

    static IntPtr Front(Request req) {
        var hwnd = GetForegroundWindow();
        if (Cancelled()) throw new Failure("PILOT_CANCELLED");
        if (observed == null || req.windowId != observed || WindowId(hwnd, req.excludePid) != observed)
            throw new Failure("PILOT_WINDOW_CHANGED");
        return hwnd;
    }

    static void Activate(Request req, IntPtr window) {
        if (WindowId(window, req.excludePid) != req.id || Cloaked(window))
            throw new Failure("PILOT_INVALID_WINDOW");
        if (Cancelled()) throw new Failure("PILOT_CANCELLED");
        if (IsIconic(window)) ShowWindowAsync(window, 9);
        if (Cancelled()) throw new Failure("PILOT_CANCELLED");
        SetForegroundWindow(window);
        for (int i = 0; i < 25 && !Cancelled(); i++) {
            if (GetForegroundWindow() == window && !IsIconic(window) && WindowId(window, req.excludePid) == req.id) return;
            Thread.Sleep(12);
        }
        if (Cancelled()) throw new Failure("PILOT_CANCELLED");
        throw new Failure("PILOT_FOCUS_FAILED");
    }

    static void Focus(Request req) {
        IntPtr window;
        if (req.id == null || !windows.TryGetValue(req.id, out window))
            throw new Failure("PILOT_INVALID_WINDOW");
        Activate(req, window);
    }

    static object FocusListed(Request req) {
        ListedWindow target;
        if (req.id == null || !discovered.TryGetValue(req.id, out target))
            throw new Failure("PILOT_INVALID_WINDOW");
        discovered.Clear();
        if (target.Handle == GetShellWindow() || Caption(target.Handle) != target.Title)
            throw new Failure("PILOT_INVALID_WINDOW");
        Activate(req, target.Handle);
        return new { ok = true };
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

    // Keep input values inside this helper. No value, length or hash is returned.
    // Notepad on Windows 11 exposes a RichEdit document rather than an Edit.
    static string InputValue(AutomationElement field) {
        try {
            var info = field.Current;
            if (info.IsPassword || !info.IsEnabled || !info.HasKeyboardFocus) return null;
            if (info.ControlType != ControlType.Edit) {
                if (info.ControlType != ControlType.Document) return null;
                using (var process = Process.GetProcessById(info.ProcessId)) {
                    if (!String.Equals(process.ProcessName, "notepad", StringComparison.OrdinalIgnoreCase)) return null;
                }
            }
            object pattern;
            string value;
            if (field.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
                value = ((TextPattern)pattern).DocumentRange.GetText(16385);
            else if (info.ControlType == ControlType.Edit && field.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
                var input = ((ValuePattern)pattern).Current;
                if (input.IsReadOnly) return null;
                value = input.Value;
            } else return null;
            return value != null && value.Length <= 16384 ? value : null;
        } catch (Exception) { return null; } // Optional readback cannot turn a completed write into a retry.
    }

    // Accept only a single insertion or selected-text replacement; a pre-existing
    // match, truncated text or an unrelated edit is not a receipt.
    static bool Inserted(string before, string after, string text) {
        if (after == null || before == after || after.Length < text.Length || after.Length - text.Length > before.Length)
            return false;
        int left = 0, right = 0;
        int rest = after.Length - text.Length;
        while (left < rest && before[left] == after[left]) left++;
        while (right < rest && before[before.Length-1-right] == after[after.Length-1-right]) right++;
        if (left + right < rest) return false;
        int match = after.IndexOf(text, rest - right, StringComparison.Ordinal);
        return match >= 0 && match <= left;
    }

    static bool TypeOrPress(Request req) {
        var focus = AutomationElement.FocusedElement;
        if (focus == null || focus.Current.IsPassword || focus.Current.ProcessId == req.excludePid)
            throw new Failure("PILOT_PRIVATE_INPUT");
        string before = req.verifyInput && req.type == "type" ? InputValue(focus) : null;
        if (req.verifyInput) {
            var live = AutomationElement.FocusedElement;
            if (live == null || live.Current.IsPassword || !Automation.Compare(live, focus))
                throw new Failure("PILOT_TARGET_CHANGED");
        }
        Front(req);
        foreach (int modifier in new int[] { 16, 17, 18, 91, 92 }) {
            if (GetAsyncKeyState(modifier) < 0) throw new Failure("PILOT_USER_INPUT");
        }
        if (req.type == "key") {
            var events = new List<Input>();
            foreach (int vk in req.keys) events.Add(Key(vk, false));
            for (int i = req.keys.Length - 1; i >= 0; i--) events.Add(Key(req.keys[i], true));
            Emit(events.ToArray());
            return false;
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
        if (before != null) {
            for (int i = 0; i < 3; i++) {
                Thread.Sleep(30);
                Front(req);
                var current = AutomationElement.FocusedElement;
                if (current == null || !Automation.Compare(current, focus)) break;
                string after = InputValue(current);
                if (after == null) break;
                if (Inserted(before, after, text)) {
                    Front(req);
                    return true;
                }
            }
        }
        return false;
    }

    static void Hit(IntPtr window, Point point) {
        if (GetAncestor(WindowFromPoint(point), 2) != window) throw new Failure("PILOT_TARGET_CHANGED");
    }

    static void CheckPrivatePoint(Point point) {
        // A cropped image may represent controls outside the bounded UIA scan.
        // Recheck at native, per-monitor physical coordinates before dispatch.
        var hit = AutomationElement.FromPoint(new System.Windows.Point(point.X, point.Y));
        if (hit == null || hit.Current.IsPassword) throw new Failure("PILOT_PRIVATE_INPUT");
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
            p = new Point { X = (int)Math.Round(rect.X + rect.Width / 2), Y = (int)Math.Round(rect.Y + rect.Height / 2) };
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
        Hit(Front(req), p);
        if (req.targetId == null) CheckPrivatePoint(p);
        if (req.type == "drag") {
            Point end = new Point { X = req.toX, Y = req.toY };
            Hit(hwnd, end);
            CheckPrivatePoint(end);
        }
        Hit(Front(req), p);
        if (!SetCursorPos(p.X, p.Y)) throw new Failure("PILOT_INPUT_REJECTED");
        if (req.type == "move") return;
        Point actual;
        if (!GetCursorPos(out actual) || Math.Abs(actual.X - p.X) > 1 || Math.Abs(actual.Y - p.Y) > 1)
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
            if (Cancelled() || observed == null || observed != req.id ||
                GetWindowThreadProcessId(GetForegroundWindow(), out pid) == 0 || pid != req.excludePid)
                return new { ok = false };
            Focus(req);
            return new { ok = true };
        }
        var hwnd = Front(req);
        if (req.type == "excel") return Excel(req, hwnd);
        if (req.type == "focus") Focus(req);
        else if (req.type == "type" || req.type == "key") {
            if (TypeOrPress(req)) return new { ok = true, inputVerified = true };
        }
        else Pointer(req, hwnd);
        return new { ok = true };
    }

    public static void Run() {
        // PowerShell hosts this method on an MTA thread; all UIA objects stay
        // here. A separate reader handles soft cancel frames and EOF even during drag or typing.
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // PER_MONITOR_AWARE_V2
        var requests = new BlockingCollection<string>(1);
        var readerJson = new JavaScriptSerializer();
        var reader = new Thread(delegate() {
            try {
                string raw;
                while ((raw = Console.ReadLine()) != null) {
                    if (raw.StartsWith("{\"type\":\"cancel\"", StringComparison.Ordinal)) {
                        try {
                            var cancel = readerJson.Deserialize<Request>(raw);
                            int target = cancel != null && cancel.seq > 0 ? cancel.seq : activeSeq;
                            if (target > cancelSeq) cancelSeq = target;
                        } catch (Exception) {
                            /* Malformed cancel falls back to cancelling any active request. */
                            int current = activeSeq;
                            if (current > cancelSeq) cancelSeq = current;
                        }
                        continue;
                    }
                    requests.Add(raw);
                }
            } catch (System.IO.IOException) { /* Parent has gone away. */ }
            finally { stopped = true; requests.CompleteAdding(); }
        });
        reader.IsBackground = true;
        reader.Start();
        var json = new JavaScriptSerializer();
        foreach (var line in requests.GetConsumingEnumerable()) {
            if (stopped) return;
            Request req;
            try { req = json.Deserialize<Request>(line); }
            catch (Exception) { return; /* Corrupt request frame closes the helper cleanly. */ }
            if (req == null) return;
            activeSeq = req.seq;
            object response;
            try {
                if (Cancelled()) throw new Failure("PILOT_CANCELLED");
                object result;
                if (req.type == "listWindows") result = new { windows = Enumerate(req, IntPtr.Zero) };
                else if (req.type == "focusWindow") result = FocusListed(req);
                else result = req.type == "observe" ? Observe(req) : Act(req);
                response = new { seq = req.seq, result = result };
            } catch (ExcelFailure error) {
                response = new { seq = req.seq, error = "PILOT_EXCEL_FAILED", message = error.Message };
            } catch (Failure error) {
                response = new { seq = req.seq, error = error.Message };
            } catch (ElementNotAvailableException) {
                response = new { seq = req.seq, error = "PILOT_TARGET_CHANGED" };
            } catch (Exception) {
                response = new { seq = req.seq, error = "PILOT_WINDOWS_FAILED" };
            } finally {
                activeSeq = 0;
            }
            Console.WriteLine(json.Serialize(response));
        }
    }
}
