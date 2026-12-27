using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    // WinForms uses low-priority WM_TIMER messages. A steady stream of
    // posted work can prevent even a responsive thread from receiving
    // either the 25 ms heartbeat or the 400 ms visibility check. Ask
    // Windows to enqueue a due timer. Only normal UI dispatch can run it.
    internal sealed class IndicatorMessages : IMessageFilter
    {
        const uint TimerMessage=0x0113, InputMask=0x1C07; // keyboard, mouse, raw input, touch, pointer
        [StructLayout(LayoutKind.Sequential)]
        struct NativeMessage
        {
            public IntPtr handle;
            public uint message;
            public IntPtr wParam,lParam;
            public uint time;
            public Point point;
            public uint reserved;
        }
        [DllImport("user32.dll",EntryPoint="PeekMessageW")]
        static extern bool PeekMessage(out NativeMessage m,IntPtr window,uint first,uint last,uint flags);
        [DllImport("user32.dll")] static extern uint GetQueueStatus(uint flags);
        long next;
        internal static long lastMessage;
        public bool PreFilterMessage(ref Message message)
        {
            long now=Session.UiTime;
            Interlocked.Exchange(ref lastMessage,now);
            if(message.Msg==TimerMessage || now<next) return false;
            next=now+15;
            // Never promote a timer ahead of pending user input. PM_NOREMOVE
            // neither consumes the message nor fabricates a heartbeat.
            if((GetQueueStatus(InputMask)>>16)==0) {
                NativeMessage unused;
                PeekMessage(out unused,IntPtr.Zero,TimerMessage,TimerMessage,0);
            }
            return false;
        }
    }

    internal sealed partial class Objective
    {
        internal static void ClearForDisplayReset()
        {
            current = inspection = null;
        }
    }

    // One short-lived controller per private stdio connection. Its UI thread never waits
    // on the agent, on a target application, or on a screenshot encoder.
    internal static class Session
    {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        static readonly Stopwatch Clock = Stopwatch.StartNew();
        internal const string DesktopMutex=@"Local\Slop.Desktop.Control.v1";
        internal static readonly ScreenReader Accessibility = new ScreenReader();
        internal static long UiTime { get { return Clock.ElapsedMilliseconds; } }
        static readonly ManualResetEvent Cancel = new ManualResetEvent(false);
        static readonly CancellationTokenSource scanStop = new CancellationTokenSource();
        internal static CancellationToken ScanCancellation { get { return scanStop.Token; } }
        static string reason;
        static long heartbeat, stopAt;
        static object indicatorDelay;
        // Publish ownership and the start time together. An idle session has no deadline.
        static long batchStarted = -1;
        static Overlay overlay;
        static long lastDispatchTick=-1,lastDispatchSequence,dispatches;
        internal static long LastDispatchTick { get { return Interlocked.Read(ref lastDispatchTick); } }
        internal static long LastDispatchSequence { get { return Interlocked.Read(ref lastDispatchSequence); } }
        // Two dispatches can share a tick, so a count tells them apart.
        internal static long Dispatches { get { return Interlocked.Read(ref dispatches); } }
        internal static void NoteDispatch()
        {
            Interlocked.Increment(ref dispatches);
            // Read the clock before the count. An event handled between the two
            // reads precedes the input and must not pass for its reaction.
            long tick=Dirty.Now;
            Interlocked.Exchange(ref lastDispatchSequence,Dirty.Sequence);
            Interlocked.Exchange(ref lastDispatchTick,tick);
        }
        internal static bool IsStopPoint(int x,int y) { return overlay!=null && overlay.IsStopPoint(x,y); }
        internal static Rectangle[] HaloBounds { get { return overlay==null ? null : overlay.HaloBounds; } }
        internal static void SuppressTrail(bool value) { if(overlay!=null) overlay.SuppressTrail(value); }
        static StreamWriter writer;
        static readonly object WriteLock = new object();
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32000000, RecursionLimit = 16 };
        static readonly JavaScriptSerializer Parser = new JavaScriptSerializer { MaxJsonLength = 262144, RecursionLimit = 12 };
        const int MaxBatchMs = 300000;
        const int MaxUiDelayMs = 4000;
        internal static void Send(object value)
        {
            lock (WriteLock) writer.WriteLine(Json.Serialize(value));
        }

        internal static void Stop(string why)
        {
            // The user can press Escape while a session is already ending. That still counts.
            if (why == "escape" || why == "button")
            {
                if (Interlocked.Exchange(ref reason, why) != null) return;
            }
            else if (Interlocked.CompareExchange(ref reason, why, null) != null) return;
            Interlocked.Exchange(ref stopAt, Clock.ElapsedMilliseconds);
            Cancel.Set();
            scanStop.Cancel();
            Accessibility.OnStop();
            // Never make the emergency hook wait for an in-flight capture.
            ThreadPool.QueueUserWorkItem(delegate { DxgiCapture.Clear(); });
        }

        static void CheckHeartbeat(long now, string source)
        {
            long gap = now - Interlocked.Read(ref heartbeat);
            if (reason != null || gap <= MaxUiDelayMs) return;
            long last = Interlocked.Read(ref IndicatorMessages.lastMessage);
            var delay = new { gapMs=gap, messageGapMs=last==0 ? -1 : Math.Max(0,now-last),
                              checkingIndicators=overlay!=null && overlay.Checking, source };
            Interlocked.CompareExchange(ref indicatorDelay,delay,null);
            Stop("indicator_unresponsive");
        }

        internal static void Check()
        {
            CheckHeartbeat(Clock.ElapsedMilliseconds,"guard");
            if (reason != null) throw new OperationCanceledException(reason);
        }

        static int batchEpoch;
        // No input while monitors may be changing, or after a display reset in the
        // same request: the request's coordinates and guards came from before it.
        internal static void CheckDisplay()
        {
            var o = overlay;
            if (o == null) return;
            if (o.DisplaySettling || (Interlocked.Read(ref batchStarted) >= 0 && o.DisplayEpoch != Volatile.Read(ref batchEpoch)))
                throw new InvalidOperationException("The display reset during this request, so Slop sent no more input. Control is kept. Observe again before continuing.");
        }

        // Start a request only on a settled display. The overlay stops the session
        // if the monitors really changed or the messages do not stop.
        static void AwaitDisplay()
        {
            var o = overlay;
            for (;;)
            {
                while (o != null && o.DisplaySettling && reason == null) Cancel.WaitOne(20);
                Check();
                int epoch = o == null ? 0 : o.DisplayEpoch;
                if (o != null && o.DisplaySettling) continue;
                // Only the serialized worker may retire observations. Never
                // rebind an in-flight request to a newer epoch.
                if (epoch != Volatile.Read(ref batchEpoch))
                {
                    Capture.ClearForDisplayReset();
                    Som.Clear();
                    Desktop.ClearForDisplayReset();
                    Objective.ClearForDisplayReset();
                    Live.ClearForDisplayReset();
                }
                if (o != null && (o.DisplaySettling || o.DisplayEpoch != epoch)) continue;
                Volatile.Write(ref batchEpoch, epoch);
                return;
            }
        }

        // Negative while monitors may still be changing.
        internal static int DisplayRevision
        {
            get
            {
                var o = overlay;
                return o == null ? 0 : o.DisplaySettling ? -1 : o.DisplayEpoch;
            }
        }

        static bool DisplayReset()
        {
            var o = overlay;
            return o != null && (o.DisplaySettling || o.DisplayEpoch != Volatile.Read(ref batchEpoch));
        }

        internal static void CheckDesktop()
        {
            Check();
            if (!Desktop.Available()) Stop("desktop_unavailable");
            Check();
        }

        internal static void Pause(int ms)
        {
            Cancel.WaitOne(ms);
            CheckDesktop();
        }

        static void Tick(object sender, EventArgs args)
        {
            long now = Clock.ElapsedMilliseconds;
            // Even if all threads were paused together, an overdue UI tick
            // must not erase a missed deadline before the watcher runs.
            CheckHeartbeat(now,"tick");
            Interlocked.Exchange(ref heartbeat, now);
            if (reason == null) return;
            // Give a cancelled drag or chord a chance to issue its matching up events.
            if (Interlocked.Read(ref batchStarted) < 0 || now - Interlocked.Read(ref stopAt) >= 450)
                Application.ExitThread();
        }

        static bool BatchExpired(long started, long now)
        {
            return started >= 0 && now - started > MaxBatchMs;
        }

        internal static long BatchRemaining()
        {
            return MaxBatchMs-BatchElapsed();
        }
        internal static long BatchElapsed() { return Clock.ElapsedMilliseconds-Interlocked.Read(ref batchStarted); }

        static void Watch(object state)
        {
            long now = Clock.ElapsedMilliseconds;
            CheckHeartbeat(now,"watch");
            if (BatchExpired(Interlocked.Read(ref batchStarted), now)) Stop("timeout");
            if (reason == null && !Desktop.Available()) Stop("desktop_unavailable");
            if (reason != null && now - Interlocked.Read(ref stopAt) > 2000)
            {
                // Environment.Exit skips finally, including the session's
                // normal cleanup when its UI thread has stopped responding.
                try { Input.ReleaseHeld(); }
                finally { try { Accessibility.Restore(); } finally { Environment.Exit(2); } }
            }
        }

        static void RunDesktop()
        {
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
            Application.EnableVisualStyles();
            using (overlay = new Overlay(Stop))
            using (var tick = new System.Windows.Forms.Timer { Interval = 25 })
            {
                if (overlay.Count == 0 || overlay.Count != GetSystemMetrics(80))
                    throw new Exception("Every display must have a visible Stop control.");
                tick.Tick += Tick;
                tick.Start();
                var messages=new IndicatorMessages();
                Application.AddMessageFilter(messages);
                Interlocked.Exchange(ref heartbeat, Clock.ElapsedMilliseconds);
                using (var watch = new System.Threading.Timer(Watch, null, 250, 250))
                {
                    new Thread(Read) { IsBackground = true, Name = "Slop input channel" }.Start();
                    try { Application.Run(); }
                    finally { Application.RemoveMessageFilter(messages); Live.Stop(); Perception.Stop(); }
                }
            }
        }

        internal static string Diagnostic(Exception e,string operation)
        {
            if(!String.IsNullOrWhiteSpace(e.Message)) return e.Message;
            return operation+" failed ("+e.GetType().Name+", HRESULT 0x"+e.HResult.ToString("X8")+
                "). Refresh ui and verify the target before continuing.";
        }

        static bool SnapshotOptions(string[] args,out int pid,out string title,out bool page,out bool includeText)
        {
            pid=0;
            title=null;
            page=true;
            includeText=false;
            for(int i=1;i<args.Length;i++)
            {
                if(args[i]=="--includeText") { includeText=true; continue; }
                if(i+1==args.Length) return false;
                string flag=args[i],value=args[++i];
                if(flag=="--pid" && int.TryParse(value,out pid) && pid>0) continue;
                if(flag=="--title" && !string.IsNullOrWhiteSpace(value)) { title=value; continue; }
                if(flag=="--scope" && (value=="page" || value=="window")) { page=value=="page"; continue; }
                return false;
            }
            return pid==0 || title==null;
        }

        // One read-only scan for hooks that run before any session exists. It
        // takes no mutex, overlay, timer, hook, focus or accessibility setting,
        // so it can also run beside a live session.
        static int Snapshot(string[] args)
        {
            writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 65536) { AutoFlush = true };
            int code=2;
            try
            {
                int pid;
                string title;
                bool page,includeText;
                if(!SnapshotOptions(args,out pid,out title,out page,out includeText))
                {
                    code=1;
                    throw new ArgumentException("Usage: Slop.exe --snapshot [--pid <pid> | --title <text>] [--scope page|window] [--includeText]");
                }
                // Match the physical pixels of a live session.
                if(!SetProcessDpiAwarenessContext(new IntPtr(-4)))
                    throw new Exception("Per-monitor DPI awareness is unavailable.");
                if(!Desktop.Available()) throw new Exception("Use an unlocked Windows desktop.");
                // No UI thread ticks here. The Join below bounds a stalled provider.
                Interlocked.Exchange(ref heartbeat,long.MaxValue);
                Map result=null;
                Exception failure=null;
                var scan=new Thread(delegate() {
                    try { result=Desktop.Snapshot(pid,title,page,includeText); }
                    catch(Exception e) { failure=e; }
                }) { IsBackground=true };
                scan.SetApartmentState(ApartmentState.MTA);
                scan.Start();
                if(!scan.Join(3000)) throw new TimeoutException("The window did not answer the snapshot in time.");
                if(failure!=null) throw failure;
                Send(result);
                return 0;
            }
            catch(Exception e)
            {
                try { Send(new { ok=false, error=Diagnostic(e,"Snapshot") }); } catch(IOException) {}
                return code;
            }
        }

        [STAThread]
        public static int Main(string[] args)
        {
            if(args.Length==1 && args[0]=="--version")
            {
                Console.WriteLine(FileVersionInfo.GetVersionInfo(typeof(Session).Assembly.Location).ProductVersion);
                return 0;
            }
            if(args.Length==1 && args[0]=="--accessibility-owner") return ScreenReader.RunOwner();
            if(args.Length==1 && args[0]=="--watch-stop") return StopWatch.Run();
            if(args.Length>0 && args[0]=="--cursor-guard")
            {
                SetProcessDpiAwarenessContext(new IntPtr(-4));
                return AuroraCursors.RunGuard(args);
            }
            if(args.Length>0 && args[0]=="--snapshot") return Snapshot(args);
            if (args.Length != 1 || args[0] != "--session") return 1;
            writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 65536) { AutoFlush = true };
            try
            {
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
                    throw new Exception("Per-monitor DPI awareness is unavailable.");
                bool acquired;
                using (var mutex = new Mutex(true, DesktopMutex, out acquired))
                {
                    if (!acquired) throw new Exception("Another Slop session owns this desktop.");
                    if (!Desktop.Available()) throw new Exception("Use an unlocked Windows desktop.");
                    Input.BeginHighResTimer();
                    Dirty.Start();
                    Accessibility.Run(RunDesktop);
                    mutex.ReleaseMutex();
                }
                if (reason == "indicator_unresponsive") Send(new { stopped=reason, indicator=indicatorDelay });
                else Send(new { stopped = reason ?? "closed" });
                return 0;
            }
            catch (Exception e)
            {
                Stop("closed");
                try { Send(new { stopped = reason, error = Diagnostic(e,"Session") }); } catch (IOException) {}
                return 2;
            }
            finally
            {
                try { Input.ReleaseHeld(); }
                finally
                {
                    try { Input.EndHighResTimer(); }
                    finally { try { Dirty.Stop(); } finally { DxgiCapture.Clear(); } }
                }
            }
        }

        static void Read()
        {
            try
            {
                using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true)))
                {
                    CheckDesktop();
                    Send(new { ready = true, version = FileVersionInfo.GetVersionInfo(typeof(Session).Assembly.Location).ProductVersion,
                               accessibility = Accessibility.Status, idleSeconds = 0,
                               displays = Desktop.Displays(overlay.StopBounds) });
                    ReadCommands(input);
                }
            }
            catch (Exception) { Stop("disconnected"); }
        }

        static void ReadCommands(TextReader input)
        {
            string line;
            while ((line = input.ReadLine()) != null)
            {
                if (line == "stop") { Stop("finished"); return; }
                Check();
                if (line.Length > 262144 || Interlocked.CompareExchange(ref batchStarted, Clock.ElapsedMilliseconds, -1) != -1)
                { Stop("protocol_error"); return; }
                ThreadPool.QueueUserWorkItem(Execute, line);
            }
            Stop("disconnected");
        }

        static bool ReadOnly(Map action, string op)
        {
            switch (op)
            {
                case "pageText": case "windows": case "state": case "ui": case "controls": case "value":
                case "wait": case "waitStable": case "taskWait": case "until": case "settle": case "ocr": case "findVisual":
                case "peek": case "mark": case "watch": case "delta": case "sync":
                    return true;
                case "observe":
                    string mode=Opt.Str(action,"mode");
                    return mode=="check" || mode=="wait" || mode=="status";
                case "shot":
                    return (!action.ContainsKey("png") || !(bool)action["png"]) &&
                           (!action.ContainsKey("copyToClipboard") || !(bool)action["copyToClipboard"]);
                default: return false;
            }
        }

        static void ReportDisplayReset(Map response, bool eligible)
        {
            if (!DisplayReset()) return;
            Capture.ClearForDisplayReset();
            response["displayReset"] = true;
            if (!eligible || reason != null || response.ContainsKey("error") || response.ContainsKey("skipped")) return;
            // Keep the old epoch bound. Recovery only permits a fresh observation.
            long until = UiTime + Math.Min(1500L, BatchRemaining());
            long remaining;
            while (overlay.DisplaySettling && (remaining = until - UiTime) > 0)
                if (Cancel.WaitOne((int)Math.Min(20L, remaining))) return;
            if (reason == null && !overlay.DisplaySettling) response["displayRecovered"] = true;
        }

        const int MaxStrokePoints=64;

        static int ReleaseGap(Map a,string op,string next)
        {
            if(op=="tap") return Opt.Num(a,"gapMs",0,200,14);
            if(op!="stroke" && op!="drag") return 0;
            // Adjacency affects the default only. An explicit dwell also
            // belongs to the last stroke, even at the end of a batch.
            return Opt.Num(a,"gapMs",0,200,next=="stroke" || next=="drag" || next=="tap" ? 12 : 0);
        }

        static Som.Target ResolveMark(Map a)
        {
            if(Live.Active || a.ContainsKey("liveFrame"))
                throw new ArgumentException("Use a snapshot frame for a numbered mark.");
            if(a.ContainsKey("control") || a.ContainsKey("x") || a.ContainsKey("y") ||
               a.ContainsKey("popup") || a.ContainsKey("editOnly") || a.ContainsKey("allowOffscreen"))
                throw new ArgumentException("Use a mark with a frame and no coordinates, control or popup.");
            // An older fullFrame carries only coordinates, even if Som still
            // has its original mark table in history.
            int id=Opt.Num(a,"frame",1,int.MaxValue);
            var mark=id==Capture.LatestFrame ? Som.Resolve(id,Opt.Num(a,"mark",1,200)) : null;
            if(mark==null)
                throw new ArgumentException("Unknown, stale or ownerless mark. Take a new window shot with som:true.");
            if(a.ContainsKey("window") && Desktop.Window(a)!=mark.Window.Handle)
                throw new ArgumentException("The frame belongs to another window. Inspect the intended window.");
            a["window"]=mark.Window.Handle.ToInt32();
            a["x"]=mark.Center.X;
            a["y"]=mark.Center.Y;
            return mark;
        }

        // Reuse one coordinate map for the samples between gesture vertices.
        static Action<Point> PathCheck(Desktop.WindowIdentity target)
        {
            var spot=new Map();
            return delegate(Point p) {
                Check();
                spot["x"]=p.X; spot["y"]=p.Y;
                Desktop.CheckPoint(spot,target.Handle);
            };
        }

        // One press through 2 to 64 points, in the coordinates of drag: image
        // pixels with a frame, physical screen pixels without one.
        static object Stroke(Map a,Action onDispatch)
        {
            Opt.Flag(a,"requireActive"); // Strokes always require the active window.
            if(a.ContainsKey("token")) throw new ArgumentException("Objective input cannot stroke.");
            object raw;
            a.TryGetValue("points",out raw);
            var list=raw as IList;
            if(list==null || list.Count<2 || list.Count>MaxStrokePoints)
                throw new ArgumentException("Expected 2 to "+MaxStrokePoints+" points.");
            string button=Opt.Str(a,"button","left");
            int ms=Opt.Num(a,"ms",1,5000,Math.Min(250,Math.Max(20,list.Count*10)));
            bool framed=a.ContainsKey("frame");
            var points=new Point[list.Count];
            for(int i=0;i<points.Length;i++)
            {
                var pair=list[i] as IList;
                if(pair==null || pair.Count!=2 || !(pair[0] is int) || !(pair[1] is int))
                    throw new ArgumentException("Expected an integer pair [x,y] at point "+(i+1)+".");
                var p=new Map{{"x",pair[0]},{"y",pair[1]}};
                if(framed)
                {
                    p["frame"]=a["frame"];
                    if(a.ContainsKey("window")) p["window"]=a["window"];
                    Capture.Translate(p);
                    // A window frame also names the window, as for drag.
                    if(p.ContainsKey("window")) a["window"]=p["window"];
                }
                points[i]=new Point(Opt.Num(p,"x"),Opt.Num(p,"y"));
            }
            if(!a.ContainsKey("window")) throw new ArgumentException("A stroke needs a window or a window frame.");
            var target=new Desktop.WindowIdentity(a);
            var clear=PathCheck(target);
            Input.Stroke(points,button,ms,delegate(Point p) {
                Check();
                if(a.ContainsKey("taskPid")) Desktop.RequireTaskOwner(a);
                if(framed || a.ContainsKey("sourceFrame")) Capture.RequireFrame(a);
                Desktop.RequireActive(target);
                clear(p);
            },clear,overlay.IsStopPoint,delegate { Check(); CheckDisplay(); onDispatch(); });
            return new {stroked=true,points=points.Length};
        }

        // Wait until the pixels of a window, or of a fixed screen area, stop
        // changing. Every tick checks Stop, the desktop, the display and the
        // window. An aborted wait fails the action like any other wait.
        static Map WaitForCalm(Map a,IntPtr window,int pid,Rectangle area,string stable,string max)
        {
            int minChangeMs=Opt.Num(a,"minChangeMs",fallback:500);
            int stableMs=Opt.Num(a,stable,fallback:140),maxMs=Opt.Num(a,max,fallback:2500);
            Func<bool> cancelled=delegate {
                try { CheckDesktop(); return false; }
                catch(OperationCanceledException) { return true; }
            };
            var result=window==IntPtr.Zero
                ? Capture.WaitForSettle(delegate { return area; },minChangeMs,stableMs,maxMs,cancelled,delegate { return true; })
                : Capture.WaitForSettle(window,pid,minChangeMs,stableMs,maxMs,cancelled,delegate {
                    try { return Desktop.ProcessOf(window)==pid; }
                    catch(Exception) { return false; }
                });
            CheckDesktop();
            CheckDisplay();
            if(result.Aborted=="window")
                throw new Exception("The window closed, hid or changed owner before its pixels settled. Refresh windows.");
            if(result.Aborted!=null)
                throw new InvalidOperationException("The display changed before the pixels settled. Observe again before continuing.");
            return result.Row();
        }
        static Map WaitStable(Map a,Desktop.WindowIdentity? verified)
        {
            // A live view is always in front, so this also finds an attached window.
            if(!verified.HasValue && a.ContainsKey("window")) verified=new Desktop.WindowIdentity(a);
            IntPtr window=verified.HasValue ? verified.Value.Handle : Desktop.Foreground();
            int pid=verified.HasValue ? verified.Value.Pid : Desktop.ProcessOf(window);
            return WaitForCalm(a,window,pid,Rectangle.Empty,"stableMs","maxMs");
        }

        // Options that also apply to the popup a shot finds in place of its window.
        static readonly string[] PopupShotKeys={"settle","settleMs","maxSettleMs","minChangeMs","diff","diffPad"};
        // The only way a shot is taken for the shot action. With settle, watch
        // the shot's window first and then always read the screen again.
        static object TakeShot(Map a,bool changed,List<object> results,Capture.Settled settled,
                               Desktop.WindowIdentity? verified,Action onDispatch)
        {
            // Lookup and evidence shots allow no other option. Take refuses them
            // and retires the previous frame.
            if(!(Opt.Flag(a,"settle") | Opt.Num(a,"settleMs",fallback:0)>0) || a.ContainsKey("lookupGuard") || a.ContainsKey("uncovered"))
                return Capture.Take(a,changed,results,settled,verified,onDispatch);
            if(settled!=null) settled.Dispose();
            if(!verified.HasValue && a.ContainsKey("window")) verified=new Desktop.WindowIdentity(a);
            var area=Capture.ShotArea(a,changed,verified);
            var calm=WaitForCalm(a,area.Target,area.Pid,area.Box,"settleMs","maxSettleMs");
            // The window had time to change since it was verified.
            if(a.ContainsKey("taskPid")) Desktop.RequireTaskOwner(a);
            if(a.ContainsKey("sourceFrame")) Capture.RequireFrame(a);
            var row=Capture.Row(Capture.Take(a,true,results,null,verified,onDispatch,settleTarget:area));
            row["settle"]=calm;
            return row;
        }

        static void Execute(object data)
        {
            int completed = 0;
            int actionCount = 0;
            bool finalClick = false, readOnly = true;
            string operation = "Action batch";
            bool changed = false, background=false, takingShot=false;
            bool unstarted=false,hovered=false,attempted=false,settingValue=false;
            var results = new List<object>();
            object shot = null;
            int priorFrame=Capture.LatestFrame;
            Capture.Feedback feedback=null;
            Capture.Settled settled = null;
            System.Threading.Tasks.Task<object> preview = null;
            var response = new Map();
            try
            {
                AwaitDisplay();
                var actions = Parser.Deserialize<Map[]>((string)data);
                if (actions == null || actions.Length < 1 || actions.Length > 64) throw new Exception("Send 1 to 64 actions.");
                actionCount = actions.Length;
                int unique = 0;
                for (int i = 0; i < actions.Length; i++)
                {
                    unstarted = hovered = attempted = false;
                    Action onDispatch = delegate { attempted = true; NoteDispatch(); };
                    CheckDesktop();
                    Desktop.RetireClosedWindows();
                    Map a = actions[i];
                    string op = Opt.Str(a, "op");
                    takingShot=op=="shot";
                    if(op=="hover") a["op"]=op="move";
                    string nextOp=i+1<actions.Length ? Opt.Str(actions[i+1],"op") : null;
                    int gapMs=ReleaseGap(a,op,nextOp);
                    background=(op=="setValue" || op=="scrollIntoView" || op=="activate" || op=="selectItem") &&
                        a.ContainsKey("background") && Equals(a["background"],true);
                    // Focus, placement and launches note no dispatch. Drop every
                    // retained view before anything that is not a plain read.
                    if(!ReadOnly(a,op)) { readOnly=false; Desktop.ForgetMirrors(); }
                    operation = "Action "+(i+1)+" ("+op+")";
                    if(op!="objective") Objective.ForgetInspection();
                    if(Live.Active && op!="objective" && op!="draw" && op!="delta" && op!="detach" && op!="sync" && op!="windows" && op!="wait" && op!="waitStable" && op!="state" &&
                       op!="ui" && op!="value" && op!="setValue" && op!="settle" && op!="scrollIntoView" && op!="selectItem" && op!="until" &&
                       op!="ocr" && op!="shot" && op!="key" && op!="text" && op!="pasteText" &&
                       op!="click" && op!="move" && op!="drag" && op!="scroll")
                        throw new Exception("Use the active live window or start in snapshot mode for this operation.");
                    if (a.ContainsKey("window") && Opt.Num(a,"window",0,int.MaxValue) == 0)
                    {
                        if (unique == 0)
                        {
                            if (op != "ui" && op != "controls" && op != "shot" && op != "ocr" && op != "findVisual" && op != "mark" && op != "state" && op != "observe")
                                throw new Exception("Expected one window. Use a returned window ID.");
                            response["skipped"] = "Expected one window. Inspect the matches and use an explicit ID. Remaining actions skipped.";
                            break;
                        }
                        a["window"] = unique;
                    }
                    Desktop.WindowIdentity? verified=null;
                    if(a.ContainsKey("taskPid")) verified=background ? Desktop.RequireBackgroundOwner(a) : Desktop.RequireTaskOwner(a);
                    if(a.ContainsKey("sourceFrame")) Capture.RequireFrame(a);
                    if(nextOp=="see")
                    {
                        if(i+2!=actions.Length || (op!="click" && op!="tap" && op!="key" && op!="text" && op!="pasteText" && op!="scroll" && op!="drag" && op!="stroke" && op!="use") ||
                            Desktop.Window(a)!=Desktop.Window(actions[i+1]))
                            throw new Exception("Use see immediately after input on the same window.");
                        feedback=new Capture.Feedback(Desktop.Window(a));
                    }
                    switch (op)
                    {
                        case "taskWait":
                            if(actions.Length!=1) throw new Exception("Wait for a task change alone.");
                            results.Add(TaskWait.Run(a,Cancel));
                            break;
                        case "objective":
                            if(actions.Length!=1) throw new Exception("Use one objective probe at a time.");
                            results.Add(Objective.Probe(a));
                            break;
                        case "objectiveChoice":
                            if(actions.Length!=1 || Live.Active) throw new Exception("Use one snapshot choice at a time.");
                            results.Add(Desktop.ObjectiveChoice(a,response,overlay.IsStopPoint));
                            break;
                        case "clipfiles":
                            if(actions.Length!=1 || Live.Active) throw new Exception("Use a single guarded file drop on a snapshot.");
                            results.Add(FileDrop.Publish(a,onDispatch));
                            break;
                        case "delta": Live.Delta(a,response); break;
                        case "draw":
                            if(actions.Length!=1) throw new Exception("Draw alone.");
                            Live.Draw(a,response,overlay.IsStopPoint);
                            break;
                        case "stream":
                            if(actions.Length!=1) throw new Exception("Attach live alone.");
                            IntPtr client=Desktop.Window(a);
                            Live.Start(client,Desktop.ProcessOf(client),a);
                            break;
                        case "sync": results.Add(Live.Sync(a)); break;
                        case "detach":
                            if(actions.Length!=1) throw new Exception("Detach live alone.");
                            Live.Detach();
                            break;
                        case "windows": results.Add(Desktop.Windows(Opt.Str(a,"title",""),out unique,
                            a.ContainsKey("exact") && (bool)a["exact"],Opt.Num(a,"pid",1,int.MaxValue,0))); break;
                        case "state": results.Add(Desktop.State(a,verified)); break;
                        case "until": results.Add(Desktop.Until(a)); break;
                        case "observe": results.Add(Perception.Run(a)); break;
                        case "remember": results.Add(Desktop.Remember(a)); break;
                        case "use": Desktop.Use(a,overlay.IsStopPoint,onDispatch); break;
                        case "focus":
                            IntPtr requested=Desktop.Window(a);
                            IntPtr blocker=Desktop.ActivePopup(requested);
                            if(blocker!=IntPtr.Zero && (!Desktop.IsWindowEnabled(requested) || Desktop.Foreground()!=requested))
                            {
                                // A disabled owner cannot receive keyboard focus. Never redirect
                                // queued parent input to its dialog or dismiss anything implicitly.
                                results.Add(new {popup=Desktop.DialogInfo(blocker)});
                                response["skipped"]="Owned popup detected. Remaining actions skipped. Inspect this popup by window ID.";
                                Desktop.Focus(blocker);
                                if(i+1<actions.Length && Opt.Str(actions[i+1],"op")=="shot" &&
                                   !actions[i+1].ContainsKey("zoom") && Desktop.ActivePopup(requested)==blocker && Desktop.Foreground()==blocker)
                                {
                                    var view=new Map{{"window",blocker.ToInt32()},{"crop","client"}};
                                    if(Opt.Flag(actions[i+1],"som")) view["som"]=true;
                                    foreach(string key in PopupShotKeys)
                                        if(actions[i+1].ContainsKey(key)) view[key]=actions[i+1][key];
                                    takingShot=true;
                                    shot=TakeShot(view,true,results,null,null,null);
                                }
                                i=actions.Length;
                            }
                            else if(a.ContainsKey("frame"))
                            {
                                if(i!=0 || blocker!=IntPtr.Zero)
                                    throw new Exception("Point focus requires a fresh unobstructed window.");
                                Desktop.FocusAt(a,requested,overlay.IsStopPoint);
                            }
                            else Desktop.Focus(requested);
                            break;
                        case "place": Desktop.Place(a); break;
                        case "launch": results.Add(Desktop.Launch(Opt.Str(a,"app"))); break;
                        case "open":
                            if(actions.Length!=1) throw new Exception("Use open alone.");
                            shot=Desktop.Open(a,results,response);
                            break;
                        case "see":
                            if(feedback==null) throw new Exception("No input baseline.");
                            shot=feedback.Result(a,results);
                            break;
                        case "ui": results.Add(Desktop.UI(a,verified:verified,publicValues:true)); break;
                        case "value": case "setValue":
                            settingValue=op=="setValue";
                            results.Add(Desktop.FieldValue(a,verified,onDispatch));
                            settingValue=false;
                            break;
                        case "reflex":
                            Capture.Reflex(a,response,overlay.IsStopPoint,onDispatch);
                            results.Add(response["reflex"]);
                            break;
                        case "findVisual":
                            // A visual lookup only. It returns coordinates and sends no input.
                            response.Remove("findVisual");
                            Capture.FindVisual(a,response);
                            results.Add(response["findVisual"]);
                            break;
                        case "activate": results.Add(Desktop.Activate(a,response,onDispatch)); break;
                        case "pageText": results.Add(Desktop.PageText(a,response)); break;
                        case "settle": results.Add(Desktop.Settle(a,verified)); break;
                        case "scrollIntoView": results.Add(Desktop.ScrollIntoView(a,verified,onDispatch)); break;
                        case "selectItem": results.Add(Desktop.SelectItem(a,verified,onDispatch)); break;
                        case "controls":
                            if(i!=actions.Length-1) throw new Exception("Put the control inspection last.");
                            Objective.Inspect(a,response);
                            break;
                        case "picker": Desktop.Picker(a,results,overlay.IsStopPoint); break;
                        case "filePick":
                            if(actions.Length!=1) throw new Exception("Use filePick alone on a snapshot.");
                            results.Add(Desktop.FilePick(a,response,overlay.IsStopPoint,onDispatch));
                            break;
                        case "menu": results.Add(Desktop.PickMenu(a,overlay.IsStopPoint)); break;
                        case "mark": Capture.Mark(a,changed); break;
                        case "watch":
                            if (Opt.Str(a,"output","shot") == "shot" && i != actions.Length-1)
                                throw new Exception("Put an image-producing watch last.");
                            shot = Capture.Watch(a,results);
                            break;
                        case "ocr": results.Add(Capture.Text(a,changed)); break;
                        case "peek":
                            if(preview!=null) throw new Exception("Use one peek per batch.");
                            preview=Preview.Begin(a,changed);
                            break;
                        case "shot":
                            if (i != actions.Length - 1) throw new Exception("Put shot last.");
                            if(Opt.Flag(a,"som"))
                            {
                                if(Live.Active) throw new ArgumentException("Use a snapshot frame for numbered marks.");
                                if(Opt.Flag(a,"grid") || Opt.Flag(a,"marks") || a.ContainsKey("boxes"))
                                    throw new ArgumentException("Use som separately from grid, marks and boxes.");
                            }
                            // Take refuses lookup and evidence shots, which also retires their frame.
                            if(Opt.Diff(a) && (a.ContainsKey("x") || a.ContainsKey("y") || a.ContainsKey("w") || a.ContainsKey("h")))
                                throw new ArgumentException("Use diff without x, y, w and h. It finds the changed part itself.");
                            shot = TakeShot(a,changed,results,settled,verified,onDispatch); break;
                        case "waitStable": results.Add(WaitStable(a,verified)); break;
                        case "wait":
                            string title = Opt.Str(a,"title","");
                            int ms = Opt.Num(a,"ms",0,5000,title.Length == 0 ? 100 : 2000);
                            if (a.ContainsKey("window") && !a.ContainsKey("w"))
                            {
                                IntPtr host=Desktop.Window(a);
                                int timeout=Opt.Num(a,"ms",0,5000,3000);
                                var watch=Stopwatch.StartNew();
                                IntPtr ready=Desktop.WaitActive(host,Desktop.ProcessOf(host),title,timeout);
                                if (title.Length!=0) unique=ready.ToInt32();
                                // Avoid returning a picture of a dialog still fading out.
                                bool beforeShot=i+1<actions.Length && Opt.Str(actions[i+1],"op")=="shot";
                                int settle=Opt.Num(a,"settle",0,750,beforeShot ? Math.Min(125,timeout/3) : 0);
                                if(settle>0) settled=Capture.Settle(ready,timeout-(int)watch.ElapsedMilliseconds,settle,beforeShot);
                                results.Add(new {window=ready.ToInt64(),active=true,waitedMs=watch.ElapsedMilliseconds});
                            }
                            else if (a.ContainsKey("window"))
                            {
                                IntPtr placed=Desktop.Window(a);
                                var expected=new Rectangle(Opt.Num(a,"x"),Opt.Num(a,"y"),Opt.Num(a,"w",48,16384),Opt.Num(a,"h",48,16384));
                                var deadline=Clock.ElapsedMilliseconds+ms;
                                while (Desktop.Bounds(placed)!=expected)
                                {
                                    if (Clock.ElapsedMilliseconds>=deadline) throw new Exception("Window did not reach requested bounds. Inspect windows.");
                                    Pause(15);
                                }
                                results.Add(new {window=placed.ToInt64(),bounds=Desktop.Box(expected)});
                            }
                            else if (title.Length == 0) Cancel.WaitOne(ms);
                            else
                            {
                                var until = Clock.ElapsedMilliseconds + ms;
                                while (true)
                                {
                                    CheckDesktop();
                                    var found = Desktop.Windows(title,out unique);
                                    if (found.Count > 0) { results.Add(found); break; }
                                    if (Clock.ElapsedMilliseconds >= until) throw new Exception("Window did not appear.");
                                    Cancel.WaitOne(35);
                                }
                            }
                            break;
                        case "stroke": results.Add(Stroke(a,onDispatch)); break;
                        case "pasteText":
                        case "key": case "text": case "click": case "tap": case "move": case "moveRel": case "drag": case "scroll":
                            if(op=="tap" && (a.ContainsKey("token") || a.ContainsKey("mark") || a.ContainsKey("control") ||
                               a.ContainsKey("popup") || a.ContainsKey("editOnly") || a.ContainsKey("count") || a.ContainsKey("modifiers") ||
                               a.ContainsKey("points") || a.ContainsKey("toX") || a.ContainsKey("toY")))
                                throw new ArgumentException("Use tap with a single window point and an optional button, ms and gapMs.");
                            bool keyboard = op == "key" || op == "text" || op == "pasteText";
                            IntPtr target = keyboard || op=="moveRel" || a.ContainsKey("window") ? Desktop.Window(a) : IntPtr.Zero;
                            int relativePid=op=="moveRel" ? Desktop.ProcessOf(target) : 0;
                            int macroPid=keyboard && a.ContainsKey("macroPid") ? Opt.Num(a,"macroPid",1,int.MaxValue) : 0;
                            bool caret=macroPid!=0 && op=="text" && Opt.Flag(a,"macroCaret") && !Live.Active && !a.ContainsKey("token");
                            IntPtr recipient=IntPtr.Zero;
                            IntPtr clickHit = IntPtr.Zero;
                            if(op=="move" && i>0)
                            {
                                var prev=actions[i-1];
                                string previous=Opt.Str(prev,"op");
                                if((previous=="click" || previous=="tap" || previous=="drag" || previous=="stroke") && prev.ContainsKey("window"))
                                    Desktop.WaitPointerRelease(Desktop.Window(prev));
                            }
                            bool guarded = a.ContainsKey("control"), initial = true;
                            if(op=="click" && a.ContainsKey("editOnly") && (bool)a["editOnly"] && !guarded)
                                throw new ArgumentException("editOnly requires an observed control ID.");
                            bool bounded = a.ContainsKey("token");
                            if(op=="pasteText" && bounded) throw new ArgumentException("Objective input cannot paste text.");
                            IntPtr? editor = bounded && guarded && op=="text" ? (IntPtr?)IntPtr.Zero : null;
                            // Only one private named action. No visual decision,
                            // multi-click, submission or general shortcut qualifies.
                            unstarted=bounded && guarded && Live.Active && actions.Length==1 &&
                                !a.ContainsKey("ticket") && !a.ContainsKey("count") &&
                                (op=="click" || op=="text" || (op=="key" &&
                                    (Opt.Str(a,"keys")=="ctrl+home" || Opt.Str(a,"keys")=="ctrl+shift+end")));
                            if(bounded) Objective.InputGuard(a,true);
                            Som.Target mark=null;
                            if(a.ContainsKey("mark") && (op=="click" || op=="move" || op=="drag")) mark=ResolveMark(a);
                            // Bind before Live translates away the frame. Like a stroke,
                            // a tap holds a button and always needs the active window.
                            bool activePress=(op=="click" || op=="tap" || op=="drag") && (Opt.Flag(a,"requireActive") ||
                                op=="tap" || a.ContainsKey("frame") || a.ContainsKey("sourceFrame") || a.ContainsKey("liveFrame"));
                            if (guarded) Desktop.ResolveControl(a,target);
                            Live.Bind(a);
                            if (!keyboard && op!="moveRel")
                            {
                                Capture.Translate(a);
                                if(mark!=null && !mark.Contains((int)a["x"],(int)a["y"]))
                                    throw new ArgumentException("Mark too small at this scale. Take a larger som shot.");
                                // Snapshot points inherit the captured owner even
                                // when the caller supplied only frame, x and y.
                                if(target==IntPtr.Zero && a.ContainsKey("window")) target=Desktop.Window(a);
                                if(op=="tap" && target==IntPtr.Zero) throw new ArgumentException("A tap needs a window or a window frame.");
                                if(op=="click" && target==IntPtr.Zero && Opt.Flag(a,"popup"))
                                    throw new ArgumentException("A popup click needs its parent window.");
                                if(target!=IntPtr.Zero) clickHit=Desktop.CheckPoint(a,target,op=="click");
                            }
                            Desktop.WindowIdentity? pointerWindow=null;
                            if(mark!=null) pointerWindow=mark.Window;
                            else if(activePress || (clickHit!=IntPtr.Zero && clickHit!=target))
                            {
                                if(target==IntPtr.Zero) throw new ArgumentException("A guarded "+op+" needs a window or a window frame.");
                                pointerWindow=new Desktop.WindowIdentity(a);
                            }
                            var destination=op=="drag" && target!=IntPtr.Zero ? new Map{{"x",a["toX"]},{"y",a["toY"]}} : null;
                            bool verifyControl = guarded && (op=="click" || op=="move");
                            // Apply the same writable-document proof as typed text.
                            Map focusAction=a;
                            if(op=="pasteText") {
                                focusAction=new Map(a);
                                focusAction["op"]="text";
                            }
                            Action inputGuard=delegate {
                                Check();
                                if(a.ContainsKey("taskPid") && (!keyboard || initial || op=="pasteText")) Desktop.RequireTaskOwner(a);
                                // The focused field can redraw after each character.
                                // Explicit targets stay pinned. Caret typing can follow a verified replacement child.
                                if(op=="text" && guarded && !initial && Live.Active && a.ContainsKey("liveBudget")) Live.CheckEditor(a);
                                else Live.Guard(a,false);
                                if(a.ContainsKey("frame")) Capture.RequireFrame(a);
                                if(op=="moveRel" && (Desktop.Foreground()!=target || Desktop.ProcessOf(target)!=relativePid ||
                                   !Desktop.IsWindowEnabled(target) || Desktop.ActivePopup(target)!=IntPtr.Zero))
                                    throw new Exception("Focus changed.");
                                if(!keyboard && op!="moveRel" && target!=IntPtr.Zero)
                                {
                                    if(Desktop.CheckPoint(a,target,op=="click")!=clickHit)
                                        throw new Exception("Popup changed. Inspect before acting.");
                                    if(pointerWindow.HasValue) Desktop.RequireActive(pointerWindow.Value,op=="click" ? clickHit : IntPtr.Zero);
                                    if(op=="tap" && !Desktop.Client(target).Contains(Opt.Num(a,"x"),Opt.Num(a,"y")))
                                        throw new ArgumentException("Tap point is outside the window client area.");
                                    if(destination!=null) Desktop.CheckPoint(destination,target);
                                }
                                if (keyboard && guarded && (initial || !caret))
                                {
                                    var edit=Desktop.CheckFocus(focusAction,initial,editor);
                                    if(editor.HasValue) editor=edit;
                                    initial = false;
                                    Check();
                                }
                                if(macroPid!=0) recipient=Desktop.KeyboardRecipient(target,macroPid,recipient,caret);
                                if (keyboard && (Desktop.Foreground()!=target || !Desktop.IsWindowEnabled(target)))
                                    throw new Exception("Focus changed. Inspect windows before typing.");
                                if (op=="key" && a.ContainsKey("title")) Desktop.RequireTitle(target,Opt.Str(a,"title"));
                                if(a.ContainsKey("sourceFrame")) Capture.RequireFrame(a);
                                if(bounded) Objective.InputGuard(a,false);
                            };
                            if(op=="pasteText")
                            {
                                FileDrop.PasteText(a,inputGuard,overlay.IsStopPoint,onDispatch);
                                break;
                            }
                            Input.Run(a,inputGuard,overlay.IsStopPoint, verifyControl || ((mark!=null || Live.Active) && op!="move") ? (Action)delegate {
                                if(verifyControl)
                                {
                                    hovered=true;
                                    int x=(int)a["x"], y=(int)a["y"];
                                    Desktop.ResolveControl(a,false,beforePress:true);
                                    if(x!=(int)a["x"] || y!=(int)a["y"])
                                        throw new Exception("Control moved during pointer verification. Inspect ui.");
                                }
                                Live.Guard(a,true);
                                if(bounded) Objective.InputGuard(a,true);
                                if(mark!=null) mark.Verify();
                            } : null, delegate {
                                if(attempted) return;
                                Check();
                                CheckDisplay();
                                if(bounded)
                                {
                                    if(a.ContainsKey("fileDrop")) FileDrop.Consume(a);
                                    Objective.BeforeDispatch(a);
                                    // The initial value is a precondition on the
                                    // first packet only. Focus remains guarded
                                    // for every following Unicode scalar.
                                    if(op=="text") a.Remove("value");
                                }
                                onDispatch();
                                unstarted=false;
                            },op=="drag" && activePress ? PathCheck(pointerWindow.Value) : null,caret);
                            if(bounded && op=="key" && a.ContainsKey("ack"))
                                Send(new {confirmed="enter",window=target.ToInt64()});
                            break;
                        default: throw new Exception("Unknown operation: " + op);
                    }
                    // A cancelled wait or read can return without finishing.
                    if(!attempted) Check();
                    if(op=="activate" && response.ContainsKey("needsForeground"))
                    {
                        // Nothing was sent. Never count this action as completed or
                        // run later actions that may depend on it.
                        response["skipped"]="No background pattern for this control. Focus the window and click it instead. Remaining actions skipped.";
                        break;
                    }
                    // A successful gesture has released its buttons. A stop in
                    // the following dwell belongs after this completed action.
                    attempted=false;
                    completed++;
                    finalClick = completed == actionCount && (op=="click" || op=="tap");
                    if(gapMs>0) Input.ReleaseGap(gapMs,Cancel);
                    Check();
                    if (op == "mark" || op == "watch" || op == "ocr" || op=="peek") changed = false;
                    else if (op != "windows" && op != "wait" && op != "waitStable" && op != "ui" && op != "until" &&
                             op != "pageText" && op != "value" && op != "settle" && op != "findVisual" &&
                             op != "state" && op != "observe" && op != "remember") changed = true;
                }
            }
            catch (Exception e) {
                // Includes identity checks and settle failures before Take.
                // Invalid options alone don't retire a previously delivered image.
                if(takingShot && shot==null && !(e is ArgumentException)) Capture.InvalidateDiff();
                if(shot==null) Capture.Undelivered(priorFrame);
                response["error"] = Diagnostic(e,operation);
                if(background && !attempted && e.Message.EndsWith("Pattern unavailable",StringComparison.Ordinal))
                    response["needsForeground"]=true;
                // The completed prefix excludes a partially delivered action.
                if(attempted) response["attempted"]=response["uncertain"]=true;
                else if(settingValue && e.Message=="ValuePattern unavailable")
                    response["unstarted"]=true;
                else if(unstarted && completed==0 && e is Live.RevisionChanged)
                    response["undispatched"]=hovered?"hover":"redraw";
            }
            finally { if(settled!=null) settled.Dispose(); }
            if (preview!=null && reason==null)
            {
                try { response["peek"]=preview.GetAwaiter().GetResult(); }
                catch (Exception e)
                {
                    if (!response.ContainsKey("error"))
                        response["error"]="Intermediate preview failed. Inspect completed actions before continuing. "+e.Message;
                }
            }
            response["completed"] = completed;
            ReportDisplayReset(response, completed == actionCount && (finalClick || readOnly));
            if (reason != null)
            {
                // A stopped reply omits the shot, even after successful encoding.
                Capture.Undelivered(priorFrame);
                if (attempted || completed > 0)
                {
                    response["stopped"] = reason;
                    if (attempted) response["attempted"] = response["uncertain"] = true;
                    try { Send(response); } catch (IOException) {}
                }
                Interlocked.Exchange(ref batchStarted,-1);
                return;
            }
            response["foreground"] = Desktop.Foreground().ToInt64();
            if (results.Count != 0) response["results"] = results;
            if (shot != null) response["shot"] = shot;
            // Do not hold the input gate while a client processes a potentially large frame.
            Interlocked.Exchange(ref batchStarted,-1);
            try { if (reason == null) Send(response); } catch (Exception) { Stop("disconnected"); }
        }
    }

    internal static class Opt
    {
        public static bool Diff(Map a)
        {
            object value;
            return (a.TryGetValue("diff",out value) && Equals(value,"auto")) || Flag(a,"diff");
        }
        public static Rectangle Box(Map a,string key,int minimum,bool nonNegativeOrigin=false)
        {
            var box=a[key] as IList;
            if(box==null || box.Count!=4 || !(box[0] is int) || !(box[1] is int) ||
               !(box[2] is int) || !(box[3] is int) || (int)box[2]<minimum || (int)box[3]<minimum)
                throw new ArgumentException("Expected "+key+" as four integers [x,y,w,h] with w and h at least "+minimum+".");
            if(nonNegativeOrigin && ((int)box[0]<0 || (int)box[1]<0))
                throw new ArgumentException("Expected non-negative x and y for "+key+".");
            return new Rectangle((int)box[0],(int)box[1],(int)box[2],(int)box[3]);
        }
        public static bool Flag(Map a, string key, bool fallback = false)
        {
            object raw;
            if (!a.TryGetValue(key, out raw)) return fallback;
            if (!(raw is bool)) throw new ArgumentException("Expected a boolean: " + key);
            return (bool)raw;
        }
        public static string Str(Map a, string key, string fallback = null)
        {
            object raw;
            if (!a.TryGetValue(key, out raw) && fallback != null) return fallback;
            if (!(raw is string) || ((string)raw).Length == 0 && fallback == null)
                throw new ArgumentException("Expected a string: " + key);
            return (string)raw;
        }
        public static int Num(Map a, string key, int min = -100000, int max = 100000, int? fallback = null)
        {
            object raw;
            if (!a.TryGetValue(key,out raw) && fallback.HasValue) return fallback.Value;
            if (!(raw is int) || (int)raw < min || (int)raw > max)
                throw new ArgumentException("Expected an integer " + min + ".." + max + ": " + key);
            return (int)raw;
        }
    }
}
