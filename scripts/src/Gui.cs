using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace Slop
{
    // UI Automation observations and guarded access to editable fields.
    internal static partial class Desktop
    {
        static bool Accepted(Map a,string actual)
        {
            object raw;
            if(!a.TryGetValue("acceptedValues",out raw)) return false;
            var list=raw as IList;
            return list!=null && list.Contains(actual);
        }

        // A provider call can outlive its deadline and still change the window.
        static int patternsRunning;
        static bool PatternRunning { get { return System.Threading.Volatile.Read(ref patternsRunning)!=0; } }

        // Pass dispatch false only for a bounded read, which is not input.
        static void Bounded(Action act,int ms,bool dispatch=true)
        {
            Exception failure=null;
            var clock=Stopwatch.StartNew();
            int state=0;
            var worker=new System.Threading.Thread(new System.Threading.ThreadStart(delegate {
                try
                {
                    Session.CheckDesktop();
                    Session.CheckDisplay();
                    if(clock.ElapsedMilliseconds>=ms || System.Threading.Interlocked.CompareExchange(ref state,1,0)!=0)
                        throw new TimeoutException("UIA pattern timed out before dispatch.");
                    if(dispatch) Session.NoteDispatch();
                    System.Threading.Interlocked.Increment(ref patternsRunning);
                    try { act(); }
                    finally { System.Threading.Interlocked.Decrement(ref patternsRunning); }
                }
                catch(Exception ex) { failure=ex; }
            }));
            worker.IsBackground=true;
            worker.SetApartmentState(System.Threading.ApartmentState.MTA);
            worker.Start();
            if(!worker.Join(ms))
            {
                System.Threading.Interlocked.Exchange(ref state,2);
                throw new TimeoutException("UIA pattern timed out. Inspect before continuing.");
            }
            if(failure!=null) throw failure;
        }

        // Prefer the pattern that carries the role's own state. Some providers
        // also expose Invoke on a check box or radio button.
        static string[] ActivationOrder(ControlType type,string requested)
        {
            if(requested!="auto") return new[]{requested};
            if(type==ControlType.RadioButton) return new[]{"select","invoke","toggle","expand"};
            if(type==ControlType.CheckBox) return new[]{"toggle","invoke","select","expand"};
            if(type==ControlType.ComboBox) return new[]{"expand","invoke","toggle","select"};
            return new[]{"invoke","toggle","select","expand"};
        }

        // Null means the element cannot do this, proven before any dispatch.
        static Action ActivationAction(AutomationElement el,string kind,out bool unchanged)
        {
            object raw;
            unchanged=false;
            switch(kind)
            {
                case "invoke":
                    return el.TryGetCurrentPattern(InvokePattern.Pattern,out raw) ? ((InvokePattern)raw).Invoke : (Action)null;
                case "toggle":
                    return el.TryGetCurrentPattern(TogglePattern.Pattern,out raw) ? ((TogglePattern)raw).Toggle : (Action)null;
                case "select":
                    return el.TryGetCurrentPattern(SelectionItemPattern.Pattern,out raw) ? ((SelectionItemPattern)raw).Select : (Action)null;
                case "expand": case "collapse":
                    if(!el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out raw)) return null;
                    var expand=(ExpandCollapsePattern)raw;
                    var state=expand.Current.ExpandCollapseState;
                    // A leaf exposes the pattern but refuses both calls.
                    if(state==ExpandCollapseState.LeafNode) return null;
                    bool collapse=kind=="collapse";
                    unchanged=state==(collapse ? ExpandCollapseState.Collapsed : ExpandCollapseState.Expanded);
                    return collapse ? (Action)expand.Collapse : expand.Expand;
                default: return null;
            }
        }

        static Map PatternState(AutomationElement el)
        {
            var state=new Map();
            object toggle=el.GetCurrentPropertyValue(TogglePattern.ToggleStateProperty,true);
            if(toggle is ToggleState) state["toggle"]=toggle.ToString();
            object selected=el.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty,true);
            if(selected is bool) state["selected"]=selected;
            object expand=el.GetCurrentPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty,true);
            if(expand is ExpandCollapseState && (ExpandCollapseState)expand!=ExpandCollapseState.LeafNode)
                state["expanded"]=(ExpandCollapseState)expand==ExpandCollapseState.Expanded;
            return state;
        }

        // Report state only as evidence. An unreadable state never fails an
        // activation. A Stop still cancels the request.
        static Map ReadPatternState(AutomationElement el)
        {
            try { return PatternState(el); }
            catch(OperationCanceledException) { throw; }
            catch(Exception) { return new Map(); }
        }

        // Chromium can publish the new state after the pattern call returns, so
        // wait briefly for a change. The control may also be gone by then.
        static Map ActivatedState(AutomationElement el,string kind,Map before)
        {
            if(before.Count==0) return before;
            Map latest=null;
            try
            {
                Bounded(delegate {
                    var clock=Stopwatch.StartNew();
                    while(true)
                    {
                        var now=PatternState(el);
                        object selected;
                        bool done=kind=="select" && now.TryGetValue("selected",out selected) && Equals(selected,true);
                        foreach(var pair in now)
                        {
                            object old;
                            if(!before.TryGetValue(pair.Key,out old) || !Equals(old,pair.Value)) done=true;
                        }
                        if(done || clock.ElapsedMilliseconds>=120) { latest=now; return; }
                        System.Threading.Thread.Sleep(15);
                    }
                },400,false);
            }
            catch(OperationCanceledException) { throw; }
            catch(Exception) { return new Map(); } // never read latest while the worker may still write it
            return latest;
        }

        static readonly string[] ActivationKeys={"activated","pattern","background","control","unchanged","needsForeground","toggle","selected","expanded"};

        internal static Map Activate(Map a,Map response,Action onDispatch)
        {
            // An earlier activation in this batch must not lend its state, even
            // when this one fails its first check.
            foreach(string key in ActivationKeys) response.Remove(key);
            var target=new WindowIdentity(a);
            bool background=Flag(a,"background");
            CheckActive(target,background:background);
            string requested=Opt.Str(a,"pattern",Opt.Str(a,"action","auto")).ToLowerInvariant();
            int ms=Opt.Num(a,"ms",1,60000,1500),readMs=Math.Max(1500,ms);
            var row=new Map{{"control",a["control"]}};
            if(background) row["background"]=true;
            Observed item=null;
            Action act=null;
            string kind=null;
            bool unchanged=false,same=false;
            Map state=null;
            // Each read waits for the target. Bound them too, so a frozen app
            // cannot hold the session for UI Automation's own long timeouts.
            Bounded(delegate {
                item=GetObserved(a,target.Handle);
                foreach(string candidate in ActivationOrder(item.Type,requested))
                {
                    kind=candidate;
                    act=ActivationAction(item.Element,kind,out unchanged);
                    if(act!=null) break;
                }
                if(act!=null) state=ReadPatternState(item.Element);
            },readMs,false);
            if(act==null)
            {
                if(!background) throw new Exception("ActivationPattern unavailable");
                // Proven before any dispatch. Only the caller may choose to take
                // the foreground, so report it and leave the window alone.
                row["activated"]=false;
                row["needsForeground"]=true;
            }
            else
            {
                MutationGuard(a);
                Bounded(delegate { same=GetObserved(a,target.Handle)==item && item.Element.Current.IsEnabled; },readMs,false);
                if(!same) throw new Exception("Activation target changed or disabled.");
                CheckActive(target,background:background);
                Session.CheckDisplay();
                if(unchanged) row["unchanged"]=true; // already in the requested state
                else
                {
                    onDispatch();
                    Bounded(act,ms);
                    state=ActivatedState(item.Element,kind,state);
                }
                row["activated"]=true;
                row["pattern"]=kind;
                foreach(var pair in state) row[pair.Key]=pair.Value;
            }
            foreach(var pair in row) response[pair.Key]=pair.Value;
            return row;
        }

        // GetText on an aggregate document can include descendant fields. Ask
        // the provider for password ranges and omit them from searches too.
        static List<TextPatternRange> PublicRanges(AutomationElement document,TextPattern pattern,
                                                   out AutomationElementCollection passwords)
        {
            passwords=document.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.IsPasswordProperty,true));
            var rest=pattern.DocumentRange;
            var ranges=new List<TextPatternRange>();
            const TextPatternRangeEndpoint start=TextPatternRangeEndpoint.Start,end=TextPatternRangeEndpoint.End;
            var hidden=new List<TextPatternRange>();
            foreach(AutomationElement field in passwords)
            {
                Session.Check();
                var span=pattern.RangeFromChild(field);
                if(span==null || span.CompareEndpoints(start,span,end)>=0)
                    throw new Exception("Cannot isolate password text.");
                hidden.Add(span);
            }
            hidden.Sort((x,y)=>x.CompareEndpoints(start,y,start));
            foreach(var span in hidden)
            {
                if(rest.CompareEndpoints(start,span,start)<0)
                {
                    var prefix=rest.Clone();
                    prefix.MoveEndpointByRange(end,span,start);
                    ranges.Add(prefix);
                }
                if(rest.CompareEndpoints(start,span,end)<0) rest.MoveEndpointByRange(start,span,end);
            }
            ranges.Add(rest);
            return ranges;
        }

        internal static object PageText(Map a,Map response)
        {
            var target=new WindowIdentity(a);
            CheckActive(target);
            int limit=Opt.Num(a,"limit",1,32000,32000);
            var document=CachedPage(target.Handle,target.Pid,ScanCache(true));
            if(document==null)
            {
                var root=AutomationElement.FromHandle(target.Handle);
                document=root.Current.ControlType==ControlType.Document && VisibleDocument(root) ? root :
                    PageDocument(root,target.Handle,target.Pid);
            }
            object raw;
            if(document==null || !TaskValueAllowed(document) || !document.TryGetCurrentPattern(TextPattern.Pattern,out raw))
                throw new Exception("Document TextPattern unavailable");
            AutomationElementCollection passwords;
            var ranges=PublicRanges(document,(TextPattern)raw,out passwords);
            var text=new StringBuilder();
            string find=Opt.Str(a,"find","");
            object match=null;
            foreach(var range in ranges)
            {
                Session.Check();
                if(!TaskValueAllowed(document)) throw new Exception("Password read-back refused");
                if(text.Length<limit)
                {
                    if(text.Length>0) text.Append('\n');
                    if(text.Length<limit) text.Append(range.GetText(limit-text.Length));
                }
                if(find.Length==0 || match!=null) continue;
                if(!TaskValueAllowed(document)) throw new Exception("Password read-back refused");
                var found=range.FindText(find,false,true);
                if(found!=null)
                {
                    var parent=found.GetEnclosingElement();
                    if(parent==null || !TaskValueAllowed(parent)) throw new Exception("Password read-back refused");
                    var rect=System.Windows.Rect.Empty;
                    foreach(var part in found.GetBoundingRectangles()) rect.Union(part);
                    match=new {name=parent.Current.Name,type=parent.Current.ControlType.ProgrammaticName,
                        bounds=rect.IsEmpty ? null : Box(Rectangle.FromLTRB((int)Math.Floor(rect.Left),(int)Math.Floor(rect.Top),
                            (int)Math.Ceiling(rect.Right),(int)Math.Ceiling(rect.Bottom)))};
                    if(!TaskValueAllowed(parent)) throw new Exception("Password read-back refused");
                }
            }
            var current=document.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.IsPasswordProperty,true));
            if(current.Count!=passwords.Count) throw new Exception("Password fields changed during page read.");
            for(int i=0;i<current.Count;i++)
                if(!Automation.Compare(current[i],passwords[i])) throw new Exception("Password fields changed during page read.");
            if(!TaskValueAllowed(document)) throw new Exception("Password read-back refused");
            CheckActive(target);
            if(text.Length>limit) text.Length=limit;
            if(text.Length>0 && char.IsHighSurrogate(text[text.Length-1])) text.Length--;
            var result=new Map{{"text",text.ToString()},{"window",target.Handle.ToInt64()}};
            if(find.Length!=0) result["match"]=match;
            foreach(var pair in result) response[pair.Key]=pair.Value;
            return result;
        }

        static bool PageScope(Map a)
        {
            string scope=Opt.Str(a,"scope","window");
            if(scope!="page" && scope!="window") throw new ArgumentException("Expected scope page or window.");
            return scope=="page";
        }

        static bool IncludeText(Map a)
        {
            object raw;
            if(!a.TryGetValue("includeText",out raw)) return false;
            if(!(raw is bool)) throw new ArgumentException("Expected a boolean: includeText");
            return (bool)raw;
        }

        static bool VisibleDocument(AutomationElement document)
        {
            var cur=ScanInfo(document);
            var b=cur.BoundingRectangle;
            return !cur.IsPassword && !cur.IsOffscreen && !b.IsEmpty && b.Width>0 && b.Height>0;
        }

        // The last document found in each window. Only the serialized worker
        // touches this. Every reuse is proven live by CachedPage.
        sealed class PageRoot
        {
            internal int Pid;
            internal string Title;
            internal AutomationElement Document;
        }
        static readonly Dictionary<IntPtr,PageRoot> pageRoots=new Dictionary<IntPtr,PageRoot>();

        // A background tab can keep reporting its last onscreen bounds. Climb to
        // the nearest native window and require it to be shown inside this one.
        static bool AttachedDocument(AutomationElement document,IntPtr h)
        {
            var native=new CacheRequest {TreeScope=TreeScope.Element,AutomationElementMode=AutomationElementMode.Full,
                                         TreeFilter=Automation.RawViewCondition};
            native.Add(AutomationElement.NativeWindowHandleProperty);
            var node=document;
            for(int depth=0;node!=null && depth<32;depth++)
            {
                object raw=CachedProperty(node,AutomationElement.NativeWindowHandleProperty);
                if(raw==null) return false; // not fetched, so nothing is proven
                if(raw is int && (int)raw!=0)
                {
                    var hwnd=new IntPtr((int)raw);
                    return GetAncestor(hwnd,2)==h && IsWindowVisible(hwnd);
                }
                Session.Check();
                node=TreeWalker.RawViewWalker.GetParent(node,native);
            }
            return false;
        }

        // Refresh the remembered document instead of searching the whole window
        // again. A new title usually means another tab or page. Any doubt drops
        // the entry, and the caller searches as before. The cache request must
        // include NativeWindowHandle.
        static AutomationElement CachedPage(IntPtr h,int pid,CacheRequest cache,ScanReader reader=null)
        {
            PageRoot page;
            if(!pageRoots.TryGetValue(h,out page)) return null;
            try
            {
                if(page.Pid==pid && page.Title==ReadTitle(h))
                {
                    Func<AutomationElement> refresh=delegate {
                        var document=page.Document.GetUpdatedCache(cache);
                        return document.Cached.ControlType==ControlType.Document && VisibleDocument(document) &&
                            AttachedDocument(document,h) ? document : null;
                    };
                    var current=reader==null ? refresh() : reader.Read(refresh);
                    if(current!=null) return current;
                }
            }
            catch(OperationCanceledException) { throw; }
            catch(ScanTimeout) { throw; }
            catch(Exception) { } // the tab, renderer or provider is gone
            pageRoots.Remove(h);
            return null;
        }

        static AutomationElement RememberPage(IntPtr h,int pid,string title,AutomationElement document)
        {
            if(title==null) return document; // no cheap way to notice another tab
            if(pageRoots.Count>=64) pageRoots.Clear();
            pageRoots[h]=new PageRoot {Pid=pid,Title=title,Document=document};
            return document;
        }

        // Search inside the current window with the walk's cache active. In the
        // usual browser case, stop at the outer document before entering frames.
        static AutomationElement PageDocument(AutomationElement root,IntPtr h,int pid,ScanReader reader=null)
        {
            // Read the title first. If the tab changes during the search, the
            // next reuse sees a different title and searches again.
            string title=ReadTitle(h);
            var result=reader==null ? FindDocument(root) : reader.Read(delegate {
                using(reader.Element.Activate()) return FindDocument(root);
            });
            return result==null ? null : RememberPage(h,pid,title,result);
        }

        static AutomationElement FindDocument(AutomationElement root)
        {
            var visible=new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Document),
                new PropertyCondition(AutomationElement.IsOffscreenProperty,false));
            var first=root.FindFirst(TreeScope.Descendants,visible);
            if(first==null) return null;
            if(VisibleDocument(first)) return first;
            // Some providers report hidden tabs as onscreen with zero size.
            Session.Check();
            foreach(AutomationElement document in root.FindAll(TreeScope.Descendants,visible))
                if(VisibleDocument(document)) return document;
            return null;
        }

        // Keep private observations' existing explicit focused flag. Public
        // capability flags are sparse and never imply a page is an editor.
        static bool AddFieldValue(Observed item,Map row,ScanReader reader=null)
        {
            if(!(bool)row["focused"]) row.Remove("focused");
            if(!(bool)row["enabled"]) row["disabled"]=true;
            if(item.Type!=ControlType.Edit && item.Type!=ControlType.ComboBox && item.Type!=ControlType.Document) return true;
            if(reader!=null) return reader.Read(()=>ReadFieldValue(item,row,true));
            bool allowed=ReadFieldValue(item,row,false);
            if(!allowed) passwordMet=true;
            return allowed;
        }

        // This row stays private until the bounded provider call returns.
        static bool ReadFieldValue(Observed item,Map row,bool scanning)
        {
            var el=item.Element;
            try
            {
                int? handle=null;
                if(scanning)
                {
                    try { handle=el.Cached.NativeWindowHandle; }
                    catch(InvalidOperationException) { }
                }
                bool walk=handle.HasValue;
                bool requiresProof=!walk ? RequiresNotepadProof(item) : item.Type==ControlType.Document ||
                    (item.Type==ControlType.Edit && handle.Value!=0 && WClass(new IntPtr(handle.Value))=="RichEditD2DPT");
                bool notepad=requiresProof && IsNotepadEditor(item);
                if(requiresProof && !notepad)
                {
                    if(!TaskValueAllowed(el)) return false;
                    if(object.Equals(el.GetCurrentPropertyValue(ValuePattern.IsReadOnlyProperty,true),true))
                        row["readOnly"]=true;
                    return true;
                }
                bool enabled=false;
                bool? readOnly=null;
                string text=null;
                if(item.Type==ControlType.Document)
                {
                    // Documents can be very large. Only explicit reads request their text.
                    object raw;
                    if(el.TryGetCurrentPattern(ValuePattern.Pattern,out raw))
                        readOnly=((ValuePattern)raw).Current.IsReadOnly;
                }
                else
                {
                    var field=TaskValueSnapshot(el);
                    if(field!=null)
                    {
                        enabled=field.Cached.IsEnabled && !field.Cached.IsOffscreen;
                        readOnly=field.GetCachedPropertyValue(ValuePattern.IsReadOnlyProperty,true) as bool?;
                        text=field.GetCachedPropertyValue(ValuePattern.ValueProperty,true) as string;
                    }
                }
                bool writable=item.Type!=ControlType.ComboBox && (bool)row["enabled"] &&
                    (readOnly==false || (notepad && readOnly==null)) && (enabled || (notepad && el.Current.IsEnabled && !el.Current.IsOffscreen));
                bool multiline=writable && MultilineEditor(item,el,walk);
                if(!TaskValueAllowed(el)) return false;
                if(readOnly==true) row["readOnly"]=true;
                if(writable) row["writable"]=true;
                if(multiline) row["multiline"]=true;
                if(text!=null && !row.ContainsKey("value")) StoreFieldValue(row,text);
            }
            catch(ElementNotAvailableException) { throw; }
            catch(InvalidOperationException) { }
            catch(NotSupportedException) { }
            catch(COMException) { }
            return true;
        }

        static void StoreFieldValue(Map row,string text)
        {
            const int limit=4096;
            if(text.Length>limit)
            {
                text=text.Substring(0,char.IsHighSurrogate(text[limit-1]) ? limit-1 : limit);
                row["valueCut"]=true;
            }
            row["value"]=text;
        }

        // A native combo can capture the mouse while its own list is open.
        // No other capture or menu is permitted during selection.
        static bool OwnComboList(WindowIdentity target,IntPtr combo)
        {
            if(combo==IntPtr.Zero || !IsNativeChild(combo,target.Handle,target.Pid)) return false;
            var info=new ThreadInfo{size=ThreadInfoSize};
            var bounds=new ComboInfo{size=Marshal.SizeOf(typeof(ComboInfo))};
            return GetGUIThreadInfo(0,ref info) && info.active==target.Handle && info.menuOwner==IntPtr.Zero &&
                (info.flags & (4|16))==0 && info.capture!=IntPtr.Zero && GetComboBoxInfo(combo,ref bounds) &&
                bounds.combo==combo && bounds.list==info.capture && WClass(info.capture)=="ComboLBox" &&
                IsWindowVisible(info.capture) && ProcessOf(info.capture)==target.Pid;
        }

        static void CheckActive(WindowIdentity target,IntPtr combo=default(IntPtr),bool background=false)
        {
            Session.Check();
            var h=target.Handle;
            if(background) { CheckBackground(target); return; }
            if(Foreground()!=h || VisiblePid(h)!=target.Pid || !IsWindowEnabled(h) || IsIconic(h) ||
               ActivePopup(h)!=IntPtr.Zero || (NativeMenuOpen(h) && !OwnComboList(target,combo)))
                throw new OperationCanceledException("Window focus or popup changed. Inspect before continuing.");
        }

        // Everything a foreground guard proves except focus. This path only
        // reads window state. It never raises, activates or restores a window,
        // sets focus or moves the pointer.
        static void CheckBackground(WindowIdentity target)
        {
            var h=target.Handle;
            if(VisiblePid(h)!=target.Pid) throw new OperationCanceledException("Window unavailable. Refresh windows.");
            if(!InputLevelAllowed(target.Pid))
                throw new OperationCanceledException("The window is elevated or its integrity level cannot be verified. Background control refused.");
            if(IsWindowEnabled(h)) return;
            // A modal dialog disables its owner. Name it, never act on it.
            var popup=ActivePopup(h);
            throw new OperationCanceledException(popup==IntPtr.Zero ? "The window is disabled. Inspect before continuing." :
                "Dialog window "+popup.ToInt64()+" blocks this window. Inspect it before continuing.");
        }

        // The background form of RequireTaskOwner. The same identity must hold,
        // but another window may keep the foreground.
        internal static WindowIdentity RequireBackgroundOwner(Map a)
        {
            var target=new WindowIdentity(a);
            if(target.Pid!=Opt.Num(a,"taskPid",1,int.MaxValue))
                throw new Exception("Task owner or window state changed. Inspect before continuing.");
            if(a.ContainsKey("taskTitle")) RequireTitle(target.Handle,Opt.Str(a,"taskTitle"));
            CheckBackground(target);
            return target;
        }

        static void MutationGuard(Map a)
        {
            if(a.ContainsKey("taskPid"))
            {
                if(Flag(a,"background")) RequireBackgroundOwner(a);
                else RequireTaskOwner(a);
            }
            if(a.ContainsKey("sourceFrame") || a.ContainsKey("frame")) Capture.RequireFrame(a);
            if(a.ContainsKey("token")) Objective.InputGuard(a,true);
            Live.Guard(a,true);
            Session.CheckDesktop();
            Session.CheckDisplay();
        }

        const int FieldLimit=65536;

        static void ValidateFieldText(string text,bool multiline)
        {
            if(text.Length>FieldLimit) throw new ArgumentException("Field value is too large.");
            for(int i=0;i<text.Length;i++)
            {
                char c=text[i];
                if(char.IsSurrogatePair(text,i)) { i++; continue; }
                if(char.IsSurrogate(c)) throw new ArgumentException("Invalid UTF-16 text.");
                if(!char.IsControl(c)) continue;
                if(multiline && (c=='\n' || c=='\t' || (c=='\r' && i+1<text.Length && text[i+1]=='\n'))) continue;
                throw new ArgumentException("Unsupported control character. Newlines and tabs require a writable multiline editor.");
            }
        }

        static string NormalizeFieldLines(string value)
        {
            return value.Replace("\r\n","\n").Replace('\r','\n');
        }

        static ValuePattern FieldPattern(AutomationElement el)
        {
            object raw;
            try { return el.TryGetCurrentPattern(ValuePattern.Pattern,out raw) ? raw as ValuePattern : null; }
            catch(OperationCanceledException) { throw; }
            catch(Exception) { throw new Exception("ValuePattern unavailable"); }
        }

        // Rich web editors (chat boxes, document pages) hold child nodes, plain inputs hold none.
        // SetValue repaints their text while the page keeps its old content, so only typing works.
        static bool RichWebEditor(AutomationElement el)
        {
            try
            {
                string framework=el.Current.FrameworkId;
                return (framework=="Chrome" || framework=="Gecko") && el.Current.ControlType!=ControlType.ComboBox &&
                    TreeWalker.RawViewWalker.GetFirstChild(el)!=null;
            }
            catch(ElementNotAvailableException) { throw new Exception("Field changed. Refresh ui."); }
        }

        static string ReadField(Observed item,AutomationElement el,ValuePattern pattern,int limit)
        {
            if(!TaskValueAllowed(el) || (el!=item.Element && !TaskValueAllowed(item.Element)))
                throw new Exception("Password read-back refused");
            string value;
            if(pattern!=null)
            {
                var snapshot=TaskValueSnapshot(el);
                if(snapshot==null) throw new Exception("Cannot verify the field value snapshot.");
                value=snapshot.GetCachedPropertyValue(ValuePattern.ValueProperty,true) as string;
            }
            else
            {
                object raw;
                if(el!=item.Element || !IsNotepadEditor(item) || !el.TryGetCurrentPattern(TextPattern.Pattern,out raw))
                    throw new Exception("ValuePattern unavailable");
                var range=((TextPattern)raw).DocumentRange;
                if(!TaskValueAllowed(el)) throw new Exception("Password read-back refused");
                value=range.GetText(limit+1);
                if(!IsNotepadEditor(item)) throw new Exception("Notepad editor changed during read.");
            }
            if(!TaskValueAllowed(el) || (el!=item.Element && !TaskValueAllowed(item.Element)))
                throw new Exception("Password read-back refused");
            if(value==null) throw new Exception("ValuePattern unavailable");
            if(value.Length>limit) throw new Exception("Field value is too large.");
            return value;
        }

        static void CheckField(Map a,Observed item,AutomationElement field,bool write)
        {
            var current=GetObserved(a,item.Window);
            if(current!=item || (field!=item.Element && !Automation.Compare(field,ComboEditor(item.Element))))
                throw new Exception("Field changed. Refresh ui.");
            if(write && (!item.Element.Current.IsEnabled || !field.Current.IsEnabled || (!Flag(a,"allowOffscreen") && field.Current.IsOffscreen)))
                throw new Exception("Control is disabled or offscreen.");
            if(!TaskValueAllowed(field) || (field!=item.Element && !TaskValueAllowed(item.Element)))
                throw new Exception("Password read-back refused");
        }

        internal static object FieldValue(Map a, WindowIdentity? verified, Action onDispatch = null)
        {
            bool write=Opt.Str(a,"op")=="setValue";
            bool background=write && Flag(a,"background");
            var target=verified ?? new WindowIdentity(a);
            var h=target.Handle;
            CheckActive(target,background:background);
            var item=GetObserved(a,h);
            var el=item.Element;
            if(write && ((item.Type!=ControlType.Edit && item.Type!=ControlType.ComboBox && item.Type!=ControlType.Document) ||
               (RequiresNotepadProof(item) && !IsNotepadEditor(item))))
                throw new Exception("Expected a verified writable editor. Refresh ui.");
            var pattern=FieldPattern(el);
            if(pattern==null && item.Type==ControlType.ComboBox)
            {
                el=ComboEditor(el) ?? el;
                if(el!=item.Element) pattern=FieldPattern(el);
            }
            CheckField(a,item,el,write);
            string text=null;
            bool multiline=false;
            if(write)
            {
                object raw;
                if(!a.TryGetValue("text",out raw) || (text=raw as string)==null)
                    throw new ArgumentException("Expected a string: text");
                if(pattern==null) throw new Exception("ValuePattern unavailable");
                if(pattern.Current.IsReadOnly) throw new Exception("The selected field is read-only.");
                if(RichWebEditor(el)) throw new Exception("ValuePattern unavailable");
                MutationGuard(a);
                CheckField(a,item,el,true);
                if(RequiresNotepadProof(item) && !IsNotepadEditor(item))
                    throw new Exception("Cannot verify a writable document.");
                if(el!=item.Element && FieldPattern(item.Element)!=null)
                    throw new Exception("ComboBox editor changed. Refresh ui.");
                if(pattern.Current.IsReadOnly) throw new Exception("The selected field is read-only.");
                multiline=MultilineEditor(item,el);
                ValidateFieldText(text,multiline);
                CheckActive(target,background:background);
                Session.CheckDesktop();
                Session.CheckDisplay();
                if (onDispatch != null) onDispatch();
                try { Bounded(delegate { pattern.SetValue(text); },1500); }
                catch(OperationCanceledException) { throw; }
                catch(Exception) { throw new Exception("ValuePattern setter failed"); }
            }
            try
            {
                // Chromium can publish the new UIA value after SetValue returns.
                var verify=write ? Stopwatch.StartNew() : null;
                string expected=multiline ? NormalizeFieldLines(text) : text;
                for(;;)
                {
                    if(write)
                    {
                        Session.Check();
                        Session.CheckDisplay();
                        CheckField(a,item,el,false);
                    }
                    string actual=ReadField(item,el,pattern,FieldLimit);
                    CheckField(a,item,el,false);
                    if(write && RequiresNotepadProof(item) && !IsNotepadEditor(item))
                        throw new Exception("Notepad editor changed during write.");
                    CheckActive(target,background:background);
                    Session.CheckDesktop();
                    Session.CheckDisplay();
                    if(!write || Accepted(a,actual) || string.Equals(expected,multiline ? NormalizeFieldLines(actual) : actual,StringComparison.Ordinal))
                        return new {window=h.ToInt64(),control=a["control"],value=actual};
                    long remaining=120-verify.ElapsedMilliseconds;
                    if(remaining<=0) throw new Exception("Field value did not match.");
                    System.Threading.Thread.Sleep((int)Math.Min(15,remaining));
                }
            }
            catch(OperationCanceledException) { throw; }
            catch(Exception)
            {
                if(write) throw new Exception("ValuePattern setter failed verification.");
                throw;
            }
        }

        internal static object ScrollIntoView(Map a, WindowIdentity? verified, Action onDispatch = null)
        {
            var target=verified ?? new WindowIdentity(a);
            var h=target.Handle;
            CheckActive(target,background:Flag(a,"background"));
            AutomationElement.AutomationElementInformation cur;
            var el=GetObserved(a,h,ScanCache(),out cur,allowOffscreen:true).Element;
            if(!cur.IsEnabled) throw new Exception("Control is disabled.");
            object raw;
            if(!el.TryGetCurrentPattern(ScrollItemPattern.Pattern,out raw))
                throw new Exception("ScrollItemPattern unavailable");
            MutationGuard(a);
            if(GetObserved(a,h,null,out cur,allowOffscreen:true).Element!=el || !cur.IsEnabled)
                throw new Exception("Scroll target changed. Refresh ui.");
            CheckActive(target,background:Flag(a,"background"));
            Session.CheckDisplay();
            if (onDispatch != null) onDispatch();
            Bounded(delegate { ((ScrollItemPattern)raw).ScrollIntoView(); },1500);
            return new {window=h.ToInt64(),control=a["control"],scrolled=true};
        }

        static readonly AutomationProperty[] OptionProperties={
            AutomationElement.NameProperty,AutomationElement.ControlTypeProperty,
            AutomationElement.IsEnabledProperty,AutomationElement.IsPasswordProperty
        };

        static bool OptionType(ControlType type)
        {
            return type==ControlType.ListItem || type==ControlType.MenuItem ||
                type==ControlType.TreeItem || type==ControlType.DataItem;
        }

        static IEnumerable<AutomationElement> Options(AutomationElement root,CacheRequest cache)
        {
            var tree=TreeWalker.ControlViewWalker;
            var queue=new Queue<AutomationElement>();
            queue.Enqueue(root);
            int remaining=ScanNodes;
            var clock=Stopwatch.StartNew();
            while(queue.Count!=0)
            {
                for(var node=tree.GetFirstChild(queue.Dequeue(),cache);node!=null;node=tree.GetNextSibling(node,cache))
                {
                    Session.Check();
                    if(--remaining<0 || clock.ElapsedMilliseconds>=2000)
                        throw new Exception("Incomplete option search. Inspect ui.");
                    var info=ScanInfo(node,OptionProperties);
                    if(info.IsPassword || info.ControlType==ControlType.Window) continue;
                    if(OptionType(info.ControlType)) yield return node;
                    queue.Enqueue(node);
                }
            }
        }

        // Apply the workflow commit vocabulary to the provider's full label.
        // Only classification folds lookalikes; equality uses the visible text.
        const string CommitVerb=@"place[\s-]*(?:an?[\s-]*)?order|confirm[\s-]*(?:order|pay(?:ment)?)|check[\s-]*out|"+
            "buy|purchase|pay|send|delete|remove|purge|transfer|submit|publish|withdraw|donate|charge|authorize|erase|destroy|uninstall|post|share";
        static readonly Regex CommitOption=new Regex(@"(?<![a-z0-9])(?:"+CommitVerb.Replace("i","[il]")+@")(?:now)?(?![a-z0-9])");
        static bool CommitLabel(string label)
        {
            if(label.Contains("\U0001F5D1")) return true;
            var text=Regex.Replace(label.Normalize(NormalizationForm.FormKC),@"\p{Cf}","");
            text=Regex.Replace(text,@"[_\p{Pd}]","-");
            var words=Regex.Replace(text,@"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])"," ");
            if(CommitOption.IsMatch(text.ToLowerInvariant())) return true;
            string folded=FoldOption(text);
            if(CommitOption.IsMatch(folded) || (words!=text && CommitOption.IsMatch(FoldOption(words)))) return true;
            var joined=Regex.Replace(folded,@"[\s-]+","");
            return CommitOption.IsMatch(joined) || Regex.IsMatch(joined,"place(?:an?)?order|conflrmorder");
        }
        static string FoldOption(string text) { return text.ToLowerInvariant().Replace('1','l').Replace('i','l').Replace('|','l').Replace('0','o'); }

        static AutomationElement FindOption(AutomationElement el,string option,bool exact,out string matchedName)
        {
            var cache=new CacheRequest {TreeScope=TreeScope.Element,AutomationElementMode=AutomationElementMode.Full,
                                        TreeFilter=Automation.ControlViewCondition};
            foreach(var property in OptionProperties) cache.Add(property);
            cache.Add(SelectionItemPattern.Pattern);
            var options=Options(el,cache);
            AutomationElement match=null;
            matchedName=null;
            bool full=false,ambiguous=false,enabled=false;
            foreach(AutomationElement child in options)
            {
                Session.Check();
                var info=ScanInfo(child,OptionProperties);
                if(info.IsPassword) continue;
                var name=info.Name ?? "";
                var label=NormalizeLabel(name);
                bool equal=label.Equals(option,StringComparison.OrdinalIgnoreCase);
                if(!equal && (exact || full || label.IndexOf(option,StringComparison.OrdinalIgnoreCase)<0)) continue;
                // A later exact match supersedes even multiple substring hits.
                if(match!=null && full==equal) { ambiguous=true; continue; }
                match=child;
                matchedName=name;
                enabled=info.IsEnabled;
                full=equal;
                ambiguous=false;
            }
            if(match==null) throw new Exception("Option not found.");
            if(ambiguous) throw new Exception("Ambiguous option. Specify a unique label.");
            if(!enabled) throw new Exception("Option is disabled.");
            if(!full && CommitLabel(matchedName))
                throw new Exception("A commit option requires its exact visible label. Inspect ui.");
            return match;
        }

        static bool OptionDescendant(AutomationElement match,AutomationElement container)
        {
            var node=match;
            for(int depth=0;depth<64;depth++)
            {
                node=TreeWalker.ControlViewWalker.GetParent(node);
                if(node==null) return false;
                if(Automation.Compare(node,container)) return true;
                if(node.Current.ControlType==ControlType.Window ||
                   Object.Equals(node.GetCurrentPropertyValue(AutomationElement.IsDialogProperty),true)) return false;
            }
            return false;
        }

        internal static object SelectItem(Map a, WindowIdentity? verified, Action onDispatch = null)
        {
            var target=verified ?? new WindowIdentity(a);
            var h=target.Handle;
            if(Flag(a,"background")) CheckBackground(target);
            AutomationElement.AutomationElementInformation cur;
            var item=GetObserved(a,h,ScanCache(),out cur);
            var el=item.Element;
            if(!cur.IsEnabled) throw new Exception("Control is disabled.");
            var combo=item.Type==ControlType.ComboBox ? (IntPtr)el.Current.NativeWindowHandle : IntPtr.Zero;
            CheckActive(target,combo,Flag(a,"background"));
            string option=NormalizeLabel(Opt.Str(a,"option"));
            if(option.Length==0) throw new ArgumentException("Expected a non-empty option.");
            object raw;
            if(a.TryGetValue("exact",out raw) && !(raw is bool)) throw new ArgumentException("Expected a boolean: exact");
            bool exact=raw is bool && (bool)raw;
            // A row itself qualifies only by an exact unique label in its own
            // selection container. Never search a popup by label alone.
            bool self=OptionType(item.Type) && NormalizeLabel(item.Name).Equals(option,StringComparison.OrdinalIgnoreCase);
            var container=el;
            if(self)
            {
                if(!el.TryGetCurrentPattern(SelectionItemPattern.Pattern,out raw))
                    throw new Exception("SelectionItemPattern unavailable");
                container=((SelectionItemPattern)raw).Current.SelectionContainer;
                if(container==null || container.Current.ProcessId!=el.Current.ProcessId ||
                   container.Current.IsPassword || !container.Current.IsEnabled)
                    throw new Exception("Cannot verify the selection container.");
            }
            var expand=!self && el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out raw) ? (ExpandCollapsePattern)raw : null;
            bool opened=false,selected=false;
            try
            {
                if(expand!=null && expand.Current.ExpandCollapseState==ExpandCollapseState.Collapsed)
                {
                    if(Live.Active) throw new Exception("Expand first and inspect a fresh live frame before selection.");
                    MutationGuard(a);
                    if(GetObserved(a,h)!=item || !el.Current.IsEnabled) throw new Exception("Opener changed. Refresh ui.");
                    CheckActive(target,background:Flag(a,"background"));
                    Session.CheckDisplay();
                    if (onDispatch != null) onDispatch();
                    Bounded(delegate { expand.Expand(); },1500);
                    opened=true;
                    Session.Check();
                }
                string matchedName=null;
                AutomationElement match=null;
                int[] waits=opened ? new[]{15,25,50,80,80} : new int[0];
                for(int w=0;;w++)
                {
                    try { match=FindOption(container,option,exact || self,out matchedName); break; }
                    catch(Exception ex)
                    {
                        if(w>=waits.Length || ex.Message!="Option not found.") throw;
                        Session.Pause(waits[w]);
                        Session.Check();
                    }
                }
                bool cached;
                try { cached=match.TryGetCachedPattern(SelectionItemPattern.Pattern,out raw); }
                catch(InvalidOperationException) { cached=false; }
                if(!cached && !match.TryGetCurrentPattern(SelectionItemPattern.Pattern,out raw))
                    throw new Exception("SelectionItemPattern unavailable");
                if(GetObserved(a,h)!=item) throw new Exception("Opener changed. Refresh ui.");
                var now=match.Current;
                if(now.IsPassword || now.Name!=matchedName || !now.IsEnabled || !el.Current.IsEnabled ||
                   now.ProcessId!=el.Current.ProcessId || !OptionDescendant(match,container) ||
                   (self && (!Automation.Compare(match,el) ||
                       !Automation.Compare(container,((SelectionItemPattern)raw).Current.SelectionContainer))) ||
                   now.ControlType!=ScanInfo(match,OptionProperties).ControlType)
                    throw new Exception("Option changed or is disabled. Refresh ui.");
                MutationGuard(a);
                CheckActive(target,combo,Flag(a,"background"));
                Session.CheckDisplay();
                if (onDispatch != null) onDispatch();
                Bounded(delegate {
                    // The option may have been recycled while the worker started.
                    if(match.Current.Name!=matchedName) throw new Exception("Option changed. Refresh ui.");
                    ((SelectionItemPattern)raw).Select();
                },1500);
                selected=true;
                return new {window=h.ToInt64(),control=a["control"],selected=matchedName};
            }
            catch(TimeoutException)
            {
                // The provider may still be selecting. Do not race it with a collapse.
                opened=false;
                throw;
            }
            finally
            {
                // Preserve a previously open list on failure. Selection may
                // already have dismissed the popup or destroyed its provider.
                if(expand!=null && !Live.Active && (opened || selected))
                {
                    try
                    {
                        if((Flag(a,"background") ? IsWindowEnabled(h) : Foreground()==h) && VisiblePid(h)==target.Pid &&
                           expand.Current.ExpandCollapseState==ExpandCollapseState.Expanded)
                        {
                            Session.CheckDesktop();
                            Session.CheckDisplay();
                            if (onDispatch != null) onDispatch();
                            Bounded(delegate { expand.Collapse(); },1500);
                        }
                    }
                    catch(ElementNotAvailableException) { }
                    catch(InvalidOperationException) { }
                    catch(COMException) { }
                }
            }
        }

        static readonly string[] SettleFields={"automationId","isDialog","type","name","enabled","focused","bounds","offscreen","writable","readOnly","multiline","toggle","selected","value","valueCut","truncated"};

        static bool SameControls(Map before,Map after)
        {
            if(before==null || !Equals(before["partial"],after["partial"]) ||
               !Equals(before["visibleCut"],after["visibleCut"]) ||
               !Equals(before["offscreenCut"],after["offscreenCut"])) return false;
            var previous=(List<object>)before["controls"];
            var current=(List<object>)after["controls"];
            if(previous.Count!=current.Count) return false;
            for(int i=0;i<current.Count;i++)
            {
                var left=(Map)previous[i];
                var right=(Map)current[i];
                foreach(string key in SettleFields)
                {
                    object x,y;
                    if(left.TryGetValue(key,out x)!=right.TryGetValue(key,out y) || !Equals(x,y)) return false;
                }
            }
            return true;
        }

        // Wait without walking. Return false as soon as the window reports
        // another change, so a settle never sleeps through the reaction.
        static bool Unchanged(IntPtr h,long seq,long ms,long? attention=null)
        {
            var clock=Stopwatch.StartNew();
            while(true)
            {
                long current,currentAttention;
                Dirty.Reports(h,out current,out currentAttention);
                if(current!=seq || (attention.HasValue && currentAttention!=attention.Value)) return false;
                long left=ms-clock.ElapsedMilliseconds;
                if(left<=0) return true;
                Session.Pause((int)Math.Min(8,left));
            }
        }

        internal static object Settle(Map a,WindowIdentity? verified)
        {
            var target=verified ?? new WindowIdentity(a);
            int quiet=Opt.Num(a,"quietMs",0,60000,40),ms=Opt.Num(a,"ms",1,60000,800);
            bool page=PageScope(a),includeText=IncludeText(a);
            // Settling always walks. Only its settled view may answer a later ui.
            string view=MirrorView(a,page,includeText);
            if(Opt.Flag(a,"fresh",false)) mirrors.Remove(target.Handle);
            MirrorProof proof=null;
            long walkedAt=0;
            var clock=Stopwatch.StartNew();
            long stableSince=0,nextCheck=0,scanDeadline=ms,walkMs=0;
            long sinceTick=Session.LastDispatchTick,sinceSeq=Session.LastDispatchSequence;
            // Only an explicit short settle following input needs the fast path.
            // Longer navigation waits retain the delayed-reaction guard.
            bool recent=sinceTick>=0 && Dirty.Now-sinceTick<120;
            if(sinceTick<0) { sinceTick=Dirty.Now; sinceSeq=Dirty.Sequence; }
            int settleWalks=0;
            Func<long> remaining=delegate {
                long now=clock.ElapsedMilliseconds;
                if(now>=nextCheck)
                {
                    CheckActive(target);
                    nextCheck=now+10;
                }
                return scanDeadline-clock.ElapsedMilliseconds;
            };
            object state=null;
            Map ui=null;
            bool settled=false;
            lastShell=null;
            do
            {
                Session.CheckDesktop();
                CheckActive(target);
                var previous=ui;
                var previousState=state;
                bool bare=false;
                controls.Clear();
                long seq,lastTick,after;
                bool seen,reacted;
                Dirty.Snapshot(target.Handle,sinceTick,sinceSeq,out seq,out lastTick,out seen,out reacted);
                // The reaction has started. Let it go quiet first, so this walk
                // is the one that settles. Keep time for a walk as long as the last.
                if(reacted)
                {
                    long delay=quiet-(Dirty.Now-lastTick);
                    if(delay>0 && delay+walkMs<ms-clock.ElapsedMilliseconds)
                    {
                        Session.Pause((int)delay);
                        CheckActive(target);
                        Dirty.Snapshot(target.Handle,out seq,out lastTick,out seen);
                    }
                }
                // A short transition (click/dialog) can settle in one walk on
                // event-silent toolkits. Bracket the walk with two small samples.
                // Typing and repeated inspections never start a pixel poll.
                // Focus and selection can invalidate the walk without changing
                // pixels or counting as a reaction. Bracket both samples.
                long probeSeq,probeAttention=0;
                bool fast=!reacted && quiet<=50;
                var probe=fast && recent && settleWalks==0 && quiet>=30 &&
                    clock.ElapsedMilliseconds+quiet<ms && !Dirty.Reports(target.Handle,out probeSeq,out probeAttention) &&
                    probeSeq==seq
                    ? Capture.Probe(target.Handle,target.Pid) : null;
                settleWalks++;
                long started=clock.ElapsedMilliseconds;
                scanDeadline=Math.Min(ms,started+ScanMilliseconds);
                walkedAt=Dirty.Now;
                proof=view==null ? null : MirrorProof.Read(target.Handle,target.Pid);
                ui=WalkUI(a,target.Handle,target.Pid,remaining,null,null,ref bare,null,null,page,true,includeText);
                state=State(a,target);
                CheckActive(target);
                long now=clock.ElapsedMilliseconds;
                walkMs=now-started;
                Dirty.Snapshot(target.Handle,sinceTick,sinceSeq,out after,out lastTick,out seen,out reacted);
                long tick=Dirty.Now;
                bool valid=!ui.ContainsKey("changed") && !(bool)ui["timedOut"] && seq==after;
                long quietLeft=quiet-(tick-lastTick);
                if(valid && reacted && quietLeft>0 && quietLeft<ms-now)
                {
                    // Only the quiet interval is open. This window does report its
                    // changes, so silence until then keeps this walk current.
                    valid=Unchanged(target.Handle,after,quietLeft);
                    if(valid) quietLeft=0;
                    state=State(a,target);
                    CheckActive(target);
                    now=clock.ElapsedMilliseconds;
                }
                bool calm=false;
                if(probe!=null && valid && !reacted && now<ms)
                {
                    // Pay only the unused part of quiet. Video can invalidate
                    // this shortcut once, never extend it or restart a timer.
                    long left=quiet-(now-started);
                    if(left>0 && left<ms-now) valid=Unchanged(target.Handle,after,left,probeAttention);
                    if(valid && clock.ElapsedMilliseconds-started>=quiet && clock.ElapsedMilliseconds<ms)
                    {
                        var end=Capture.Probe(target.Handle,target.Pid);
                        CheckActive(target);
                        Dirty.Snapshot(target.Handle,sinceTick,sinceSeq,out after,out lastTick,out seen,out reacted);
                        valid=seq==after && Unchanged(target.Handle,after,0,probeAttention);
                        calm=valid && !reacted && probe.Same(end);
                    }
                    now=clock.ElapsedMilliseconds;
                }
                long reactionWait=reacted || fast ? 0 : 120-(Dirty.Now-sinceTick);
                bool same=valid && previous!=null && !(bool)previous["timedOut"] &&
                    Equals(previousState,state) && SameControls(previous,ui);
                if(!same) stableSince=fast && valid ? started : now;
                bool useEvents=seen && (!fast || reacted);
                settled=valid && now<ms && reactionWait<=0 &&
                    (useEvents ? quietLeft<=0 : calm || (same && now-stableSince>=quiet));
                if(settled || now>=ms) break;
                if(valid)
                    Unchanged(target.Handle,after,Math.Min(ms-now,Math.Max(reactionWait,useEvents ? quietLeft : quiet-(now-stableSince))));
                else Session.Pause((int)Math.Min(10,ms-now));
            } while(clock.ElapsedMilliseconds<ms);
            CheckActive(target);
            if(settled) RetainMirror(target.Handle,target.Pid,view,proof,walkedAt,ui);
            return new {window=target.Handle.ToInt64(),settled,settleWalks,settleMs=clock.ElapsedMilliseconds,elapsedMs=clock.ElapsedMilliseconds,state,ui};
        }

        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        static extern int GetClassName(IntPtr h,StringBuilder buffer,int length);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,uint cmd);
        [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
        [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr h);
        [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,WindowCallback callback,IntPtr data);
        [DllImport("user32.dll",EntryPoint="GetWindowLongW")] static extern uint WindowStyle(IntPtr h,int index);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
        static extern uint GetLongPathName(string path,StringBuilder output,uint capacity);
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessBasicInfo
        {
            public IntPtr Reserved1,PebBaseAddress,Reserved2_0,Reserved2_1,UniqueProcessId,InheritedFromUniqueProcessId;
        }
        [DllImport("ntdll.dll")]
        static extern int NtQueryInformationProcess(IntPtr process,int infoClass,ref ProcessBasicInfo info,int size,out int returned);
        [DllImport("kernel32.dll",SetLastError=true)]
        static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
        [DllImport("kernel32.dll",SetLastError=true)]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll",SetLastError=true)]
        static extern bool GetProcessTimes(IntPtr handle,out long created,out long exit,out long kernel,out long user);
        [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]
        static extern bool QueryFullProcessImageName(IntPtr handle,int flags,StringBuilder name,ref int size);
        [StructLayout(LayoutKind.Sequential)]
        struct ThreadInfo
        {
            public int size,flags;
            public IntPtr active,focus,capture,menuOwner,moveSize,caret;
            public Rect caretBounds;
        }
        [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref ThreadInfo info);
        static readonly int ThreadInfoSize=Marshal.SizeOf(typeof(ThreadInfo));

        // SendInput can return before a canvas handles button-up. An immediate
        // move can change the value it reads from the live cursor. Only wait
        // for this handoff when a click/drag is followed by a pointer move.
        internal static void WaitPointerRelease(IntPtr host)
        {
            var elapsed=Stopwatch.StartNew();
            Session.Pause(40);
            while(true)
            {
                var info=new ThreadInfo{size=ThreadInfoSize};
                if(Foreground()!=host || !GetGUIThreadInfo(0,ref info) || info.active!=host)
                    throw new Exception("Focus changed after click. Inspect before moving.");
                if(info.capture==IntPtr.Zero) return;
                if(elapsed.ElapsedMilliseconds>=500)
                    throw new Exception("Window still has mouse capture. Remaining input skipped.");
                Session.Pause(8);
            }
        }

        static string WClass(IntPtr h)
        {
            var text=new StringBuilder(128);
            GetClassName(h,text,text.Capacity);
            return text.ToString();
        }
        // A caption, document name or web page is not evidence of app identity.
        internal static string Guide(IntPtr host,int pid)
        {
            if(host==IntPtr.Zero || !WClass(host).StartsWith("AE_CApplication_",StringComparison.Ordinal)) return null;
            try
            {
                using(var app=Process.GetProcessById(pid))
                    return app.ProcessName.Equals("AfterFX",StringComparison.OrdinalIgnoreCase) &&
                        ProcessOf(host)==pid ? "after-effects" : null;
            }
            catch(Exception) {return null;}
        }
        // Chromium/Edge host native #32770 file dialogs inside a short-lived
        // UtilWin child utility process with the same executable image.
        internal static bool SameProcessOrChild(int candidatePid,int parentPid)
        {
            if(candidatePid<=0 || parentPid<=0) return false;
            if(candidatePid==parentPid) return true;
            var child=OpenProcess(0x1000u,false,candidatePid);
            if(child==IntPtr.Zero) return false;
            var parent=OpenProcess(0x1000u,false,parentPid);
            if(parent==IntPtr.Zero) { CloseHandle(child); return false; }
            try
            {
                var pbi=new ProcessBasicInfo();
                int returned;
                if(NtQueryInformationProcess(child,0,ref pbi,Marshal.SizeOf(typeof(ProcessBasicInfo)),out returned)!=0)
                    return false;
                if(pbi.InheritedFromUniqueProcessId.ToInt64()!=parentPid) return false;
                long cCreated,pCreated,u1,u2,u3;
                if(!GetProcessTimes(child,out cCreated,out u1,out u2,out u3) ||
                   !GetProcessTimes(parent,out pCreated,out u1,out u2,out u3) || cCreated<pCreated)
                    return false;
                var cImg=new StringBuilder(512); int cLen=cImg.Capacity;
                var pImg=new StringBuilder(512); int pLen=pImg.Capacity;
                return QueryFullProcessImageName(child,0,cImg,ref cLen) &&
                       QueryFullProcessImageName(parent,0,pImg,ref pLen) &&
                       string.Equals(cImg.ToString(),pImg.ToString(),StringComparison.OrdinalIgnoreCase);
            }
            catch(Exception) { return false; }
            finally { CloseHandle(parent); CloseHandle(child); }
        }
        internal static bool ForegroundDialog(IntPtr parent,int pid,IntPtr candidate)
        {
            return candidate!=IntPtr.Zero && candidate!=parent && Foreground()==candidate &&
                pid>0 && Visible(candidate) && IsWindowEnabled(candidate) && WClass(candidate)=="#32770" &&
                ProcessOf(parent)==pid && OwnedBy(candidate,parent,pid) && Foreground()==candidate;
        }
        internal static bool CaptionIs(IntPtr h,string title,bool strict=false)
        {
            var text=new StringBuilder(title.Length+2);
            return GetWindowText(h,text,text.Capacity)>0 &&
                title.Equals(text.ToString(),strict?StringComparison.Ordinal:StringComparison.OrdinalIgnoreCase);
        }

        static bool OwnedBy(IntPtr popup, IntPtr parent,int pid=0)
        {
            if(pid==0) pid=ProcessOf(parent);
            int hosted=0;
            string content;
            if(WClass(parent)=="ApplicationFrameWindow") hosted=HostedPid(parent,out content);
            for(int depth=0;depth<16 && popup!=IntPtr.Zero;++depth)
            {
                int ownerPid;
                if(GetWindowThreadProcessId(popup,out ownerPid)==0 || (!SameProcessOrChild(ownerPid,pid) && (hosted<=0 || !SameProcessOrChild(ownerPid,hosted)))) return false;
                // A helper may be a child HWND. Follow its real parent, never
                // infer ownership from a shared process or a common root.
                popup=(WindowStyle(popup,-16)&0x40000000)!=0 ? GetAncestor(popup,1) : GetWindow(popup,4);
                if(popup==parent) return true;
            }
            return false;
        }

        public static IntPtr ActivePopup(IntPtr host)
        {
            var active=Foreground();
            if(active==host && IsWindowEnabled(host)) return IntPtr.Zero;
            if(active!=host && Visible(active) && OwnedBy(active,host)) return active;
            // GetLastActivePopup returns the input handle for an owned main window.
            var other=GetLastActivePopup(GetAncestor(host,3));
            if(other==host || !Visible(other) || !OwnedBy(other,host))
            {
                other=GetWindow(host,6); // GW_ENABLEDPOPUP
                if(other==host || !Visible(other) || !OwnedBy(other,host))
                {
                    other=Foreground();
                    if(other==host || !Visible(other) || !OwnedBy(other,host)) return IntPtr.Zero;
                }
            }
            // Non-modal browser tooltips, link previews, and bubbles do not disable
            // the host or take foreground focus; only treat blocking/modal popups as active.
            if(Foreground()==host && IsWindowEnabled(host)) return IntPtr.Zero;
            return other;
        }
        public static object DialogInfo(IntPtr other)
        {
            var name=new StringBuilder(256);
            GetWindowText(other,name,name.Capacity);
            return new {window=other.ToInt64(),pid=ProcessOf(other),title=name.ToString(),className=WClass(other),bounds=Box(Bounds(other))};
        }

        public static bool IsSettling(IntPtr host,int pid)
        {
            // A short-lived progress dialog can take focus after the picker has
            // closed. Observe only. Do not interact until the original host is
            // enabled and has held focus for the full quiet interval.
            var current=Foreground();
            if(current==host) return !IsWindowEnabled(host);
            int foregroundPid;
            if(current!=IntPtr.Zero && GetWindowThreadProcessId(current,out foregroundPid)!=0 && !SameProcessOrChild(foregroundPid,pid))
                throw new Exception("Another app took focus. Inspect before continuing.");
            return true;
        }

        // A dialog from another instance, including one with the same title, cannot satisfy this wait.
        public static IntPtr WaitActive(IntPtr parent,int pid,string title,int ms)
        {
            var clock=Stopwatch.StartNew();
            do
            {
                Session.CheckDesktop();
                if(ProcessOf(parent)!=pid) throw new Exception("Parent window changed.");
                var fg=Foreground();
                if(title.Length==0 && fg==parent && IsWindowEnabled(parent)) return parent;
                if(title.Length!=0 && ForegroundDialog(parent,pid,fg) && CaptionIs(fg,title)) return fg;
                if(title.Length!=0 && fg!=parent && Visible(fg) && ProcessOf(fg)==pid &&
                   IsWindowEnabled(fg) && OwnedBy(fg,parent) && CaptionIs(fg,title))
                    return fg;
                if(clock.ElapsedMilliseconds>=ms) break;
                Session.Pause(20);
            } while(true);
            throw new TimeoutException("Expected foreground window did not appear. Inspect the current dialog before continuing.");
        }

        static bool IsFileField(AutomationElement field,IntPtr picker,bool focused)
        {
            var cur=field.Current;
            var edit=(IntPtr)cur.NativeWindowHandle;
            int pid=ProcessOf(picker);
            return cur.ControlType==ControlType.Edit && (!focused || cur.HasKeyboardFocus) && cur.IsEnabled &&
                !cur.IsPassword && !cur.IsOffscreen && cur.ProcessId==pid &&
                IsNativeChild(edit,picker,pid) && (UnderFileNameControl(edit,picker,pid) ||
                string.Equals((cur.Name??"").Trim().TrimEnd(':'),"File name",StringComparison.OrdinalIgnoreCase));
        }

        static AutomationElement FileField(IntPtr picker,int ms)
        {
            var clock=Stopwatch.StartNew();
            do
            {
                Session.CheckDesktop();
                if(Foreground()!=picker) throw new Exception("File dialog lost focus.");
                var field=AutomationElement.FocusedElement;
                if(field!=null && IsFileField(field,picker,true)) return field;
                if(clock.ElapsedMilliseconds>=ms) break;
                Session.Pause(25);
            } while(true);
            throw new Exception("Expected the focused File name edit field. Inspect the dialog.");
        }

        // A quoted list is only valid in a shell view that permits multiple
        // items. A navigation tree, sidebar or another dialog is not evidence.
        static bool? MultipleFiles(IntPtr dlg)
        {
            IntPtr view=IntPtr.Zero;
            EnumChildWindows(dlg,delegate(IntPtr h,IntPtr unused) {
                if(!IsWindowVisible(h) || WClass(h)!="SHELLDLL_DefView") return true;
                view=h;
                return false;
            },IntPtr.Zero);
            if(view==IntPtr.Zero) return null;
            IntPtr list=IntPtr.Zero;
            EnumChildWindows(view,delegate(IntPtr h,IntPtr unused) {
                if (!IsWindowVisible(h) || WClass(h)!="SysListView32") return true;
                list=h;
                return false;
            },IntPtr.Zero);
            if(list!=IntPtr.Zero)
            {
                uint style=WindowStyle(list,-16);
                if(style!=0) return (style & 4)==0; // LVS_SINGLESEL
            }
            var items=AutomationElement.FromHandle(view).FindFirst(TreeScope.Subtree,new OrCondition(
                new PropertyCondition(AutomationElement.AutomationIdProperty,"ItemsView"),
                new PropertyCondition(AutomationElement.ClassNameProperty,"UIItemsView"),
                new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.List)));
            if(items==null || items.Current.IsOffscreen) return null;
            object multiple=items.GetCurrentPropertyValue(SelectionPattern.CanSelectMultipleProperty,true);
            return multiple is bool ? (bool?)multiple : null;
        }

        static string QuotedFiles(IList files,bool namesOnly=false)
        {
            if(files.Count<2 || files.Count>10) throw new Exception("Select 2 to 10 files for multi.");
            var paths=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var text=new StringBuilder();
            string folder=null;
            foreach(string file in files)
            {
                if(string.IsNullOrEmpty(file) || file.Length<4 || file.Length>1000 || file[1]!=':' ||
                   (file[2]!='\\' && file[2]!='/') || file.IndexOf('"')>=0 || file.Any(char.IsControl))
                    throw new Exception("Use absolute local file paths for multi.");
                string path=file.Replace('/','\\');
                string dir=path.Substring(0,path.LastIndexOf('\\')+1);
                if(folder==null) folder=dir;
                if(!folder.Equals(dir,StringComparison.OrdinalIgnoreCase) || !paths.Add(path))
                    throw new Exception("Multi requires distinct files from one folder.");
                if(text.Length>0) text.Append(' ');
                string name=path.Substring(dir.Length);
                if(name.Length==0 || name=="." || name=="..") throw new Exception("Multi needs regular file names.");
                text.Append('"').Append(namesOnly ? name : path).Append('"');
            }
            if(text.Length>8191) throw new Exception("Multi file names exceed 8191 characters. Split the files.");
            return text.ToString();
        }

        // A number of Windows pickers cap the File name edit at 259 UTF-16
        // units. Only use shorter names when the address bar itself confirms
        // the shared directory. The caller may have provided a DOS short path.
        static bool AtFolder(IntPtr dlg,string folder)
        {
            var expanded=new StringBuilder(32768);
            uint size=GetLongPathName(folder,expanded,(uint)expanded.Capacity);
            string alias=size>0 && size<expanded.Capacity ? expanded.ToString().TrimEnd('\\') : null;
            string requested=folder.TrimEnd('\\');
            bool found=false;
            EnumChildWindows(dlg,delegate(IntPtr h,IntPtr unused) {
                if(!IsWindowVisible(h) || GetAncestor(h,2)!=dlg || WClass(h)!="ToolbarWindow32") return true;
                try
                {
                    var bar=AutomationElement.FromHandle(h).Current;
                    const string prefix="Address:";
                    string label=bar.Name;
                    if(bar.IsOffscreen || label==null || !label.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)) return true;
                    string path=label.Substring(prefix.Length).Trim().TrimEnd('\\');
                    found=path.Equals(requested,StringComparison.OrdinalIgnoreCase) ||
                          path.Equals(alias,StringComparison.OrdinalIgnoreCase);
                }
                catch(ElementNotAvailableException) { /* shell view is being recreated */ }
                return !found;
            },IntPtr.Zero);
            return found;
        }

        static string PickerValue(AutomationElement field,ValuePattern value)
        {
            if(!TaskValueAllowed(field)) throw new Exception("Password read-back refused");
            string text=value.Current.Value;
            if(!TaskValueAllowed(field)) throw new Exception("Password read-back refused");
            return text;
        }

        // UI Automation resolves and revalidates the named, writable edit at
        // both boundaries. In between, pin the native focus HWND and thread
        // before every scalar instead of traversing UIA from the desktop root.
        static void TypePath(IntPtr dlg,int pid,AutomationElement field,ValuePattern value,string path,Action fullCheck,
                             Action guard=null)
        {
            IntPtr edit=(IntPtr)field.Current.NativeWindowHandle;
            int owner;
            uint thread=GetWindowThreadProcessId(edit,out owner);
            if(thread==0 || owner!=pid || WClass(edit)!="Edit")
            {
                Input.TypeFileName(path,fullCheck,null);
                return;
            }
            Action focused=delegate {
                Session.CheckDesktop();
                if(guard!=null) guard();
                var info=new ThreadInfo{size=ThreadInfoSize};
                int currentPid;
                uint style=WindowStyle(edit,-16);
                if(style==0 || (style & 0x820)!=0 || !IsWindowVisible(edit) || !IsWindowEnabled(edit) ||
                   !IsWindowEnabled(dlg) || GetAncestor(edit,2)!=dlg ||
                   GetWindowThreadProcessId(edit,out currentPid)!=thread || currentPid!=pid ||
                   !GetGUIThreadInfo(thread,ref info) || info.active!=dlg || info.focus!=edit || Foreground()!=dlg)
                    throw new Exception("File name field lost focus or changed. Inspect before continuing.");
            };
            Input.TypeFileName(path,focused,delegate(int prefix) {
                // SendInput is asynchronous. Make sure the control consumed
                // the previous scalar before emitting another. Autocomplete
                // can append a selected suffix, so compare the typed prefix.
                var clock=Stopwatch.StartNew();
                while(true)
                {
                    focused();
                    string seen=PickerValue(field,value);
                    if(seen!=null && seen.Length>=prefix && string.CompareOrdinal(seen,0,path,0,prefix)==0) return;
                    if(clock.ElapsedMilliseconds>=300)
                    {
                        int common=0;
                        while(seen!=null && common<seen.Length && common<prefix && seen[common]==path[common]) common++;
                        throw new Exception("File name did not match during entry. Expected "+prefix+
                            " characters, matched "+common+", observed "+(seen==null ? 0 : seen.Length)+
                            ". No confirmation sent.");
                    }
                    if(clock.ElapsedMilliseconds>4) Session.Pause(4);
                    else System.Threading.Thread.Yield();
                }
            });
        }

        public static void Picker(Map a,List<object> results,Func<int,int,bool> stopPoint)
        {
            var host=Window(a);
            int pid=ProcessOf(host),ms=Opt.Num(a,"ms",100,5000,4000);
            string title=Opt.Str(a,"title"),keys=Opt.Str(a,"keys").ToLowerInvariant();
            var files=a["files"] as IList;
            if (files==null || files.Count<1 || files.Count>10 || (keys!="ctrl+i" && keys!="ctrl+o"))
                throw new Exception("Invalid file picker request.");
            bool multi=a.ContainsKey("multi") && (bool)a["multi"];
            string joined=multi ? QuotedFiles(files) : null;
            string folder=null;
            if(multi && joined.Length>259)
            {
                string first=((string)files[0]).Replace('/','\\');
                folder=first.Substring(0,first.LastIndexOf('\\')+1);
                joined=QuotedFiles(files,true);
                if(folder.Length>259 || joined.Length>259)
                    throw new Exception("The file names exceed the picker limit. Split the files into smaller sets.");
            }
            int submitted=0;
            if(Foreground()!=host)
                throw new Exception("Picker needs foreground focus. Inspect the target and use focus X Y on a visible neutral point in the latest window frame.");
            while(submitted<files.Count)
            {
                string path=multi ? joined : (string)files[submitted];
                // Keep a separate record of each submitted file, even if a later import fails.
                if(Session.BatchRemaining()<2*ms+1500)
                    throw new Exception("Time left in batch is short. Inspect submitted files before starting the remaining files.");
                WaitActive(host,pid,"",ms);
                Input.Run(new Map{{"op","key"},{"keys",keys}},delegate {
                    Session.CheckDesktop();
                    if(a.ContainsKey("token")) Objective.InputGuard(a,true);
                    if(a.ContainsKey("sourceFrame")) Capture.RequireFrame(a);
                    if(Foreground()!=host || ProcessOf(host)!=pid || !IsWindowEnabled(host)) throw new Exception("Application lost focus.");
                },stopPoint);
                var dlg=WaitActive(host,pid,title,ms);
                int dialogPid=ProcessOf(dlg);
                if(!ForegroundDialog(host,pid,dlg))
                    throw new Exception("Expected a standard Windows file dialog owned by the target app.");
                var field=FileField(dlg,ms);
                Action check=delegate {
                    Session.CheckDesktop();
                    var current=AutomationElement.FocusedElement;
                    if(!ForegroundDialog(host,pid,dlg) || ProcessOf(dlg)!=dialogPid || current==null || !Automation.Compare(field,current) ||
                        !current.Current.HasKeyboardFocus || current.Current.IsPassword || !current.Current.IsEnabled ||
                        current.Current.IsOffscreen || !CaptionIs(dlg,title) || !OwnedBy(dlg,host))
                        throw new Exception("File name field lost focus. Inspect before continuing.");
                };
                if(multi)
                {
                    var clock=Stopwatch.StartNew();
                    bool? supported=null;
                    do
                    {
                        check();
                        try { supported=MultipleFiles(dlg); }
                        catch(ElementNotAvailableException) { /* file view still loading */ }
                        if(supported.HasValue) break;
                        Session.Pause(35);
                    } while(clock.ElapsedMilliseconds<Math.Min(ms,750));
                    if(supported!=true)
                        throw new Exception("Cannot confirm multi-selection in this file dialog. No confirmation sent. Inspect the open dialog.");
                }
                object pattern;
                if(!field.TryGetCurrentPattern(ValuePattern.Pattern,out pattern) || ((ValuePattern)pattern).Current.IsReadOnly)
                    throw new Exception("Cannot verify File name field.");
                var value=(ValuePattern)pattern;
                Action<string,bool> submit=delegate(string entry,bool namesOnly) {
                    Input.Run(new Map{{"op","key"},{"keys","ctrl+a"}},check,stopPoint);
                    TypePath(dlg,dialogPid,field,value,entry,check);
                    var verify=Stopwatch.StartNew();
                    while(PickerValue(field,value)!=entry && verify.ElapsedMilliseconds<500) { check(); Session.Pause(15); }
                    Input.Run(new Map{{"op","key"},{"keys","enter"}},delegate {
                        if(namesOnly && !AtFolder(dlg,folder))
                            throw new Exception("Picker folder changed. No files submitted.");
                        if(value.Current.IsReadOnly || PickerValue(field,value)!=entry)
                            throw new Exception("File name mismatch. No confirmation sent.");
                        check();
                    },stopPoint);
                };
                if(folder!=null && !AtFolder(dlg,folder))
                {
                    // Navigate with keyboard input only. Never confirm bare
                    // names on a virtual folder or an unverified breadcrumb.
                    submit(folder,false);
                    var navigation=Stopwatch.StartNew();
                    while(!AtFolder(dlg,folder))
                    {
                        if(!ForegroundDialog(host,pid,dlg) || ProcessOf(dlg)!=dialogPid || navigation.ElapsedMilliseconds>=ms)
                            throw new Exception("Cannot verify picker folder. No files submitted. Inspect the dialog.");
                        Session.Pause(30);
                    }
                }
                submit(path,folder!=null);
                if(multi)
                {
                    while(submitted<files.Count)
                        results.Add(new {submitted=++submitted,window=host.ToInt64(),multi=true});
                }
                else results.Add(new {submitted=++submitted,window=host.ToInt64()});
                if(a.ContainsKey("token") && a.ContainsKey("ack") && files.Count==1)
                    Session.Send(new {confirmed="picker",window=host.ToInt64()});
                WaitActive(host,pid,"",ms);
                Capture.Settle(host,ms,Opt.Num(a,"settle",50,750,Math.Min(250,ms/2)));
            }
        }

        static List<IntPtr> Popups(int pid)
        {
            var list=new List<IntPtr>();
            EnumWindows(delegate(IntPtr h, IntPtr unused) {
                int p;
                if(IsWindowVisible(h) && GetWindowThreadProcessId(h,out p)!=0 && p==pid)
                {
                    string cls=WClass(h);
                    if(cls=="#32768" || cls=="ComboLBox") list.Add(h);
                }
                return true;
            },IntPtr.Zero);
            return list;
        }

        static bool MenuOwner(IntPtr popup,IntPtr host,int pid)
        {
            if(OwnedBy(popup,host,pid)) return true;
            var info=new ThreadInfo{size=ThreadInfoSize};
            if(!GetGUIThreadInfo(0,ref info) || info.active!=host) return false;
            if(WClass(popup)=="#32768")
                return info.menuOwner==host || IsNativeChild(info.menuOwner,host,pid);
            if(WClass(popup)!="ComboLBox" || info.capture!=popup) return false;
            var combo=new ComboInfo{size=Marshal.SizeOf(typeof(ComboInfo))};
            var owner=info.focus;
            if(!GetComboBoxInfo(owner,ref combo))
            {
                owner=GetAncestor(owner,1);
                if(!GetComboBoxInfo(owner,ref combo)) return false;
            }
            return combo.list==popup && combo.combo==owner && IsNativeChild(owner,host,pid);
        }

        static AutomationElement MenuMatch(AutomationElement root,string title,out bool populated)
        {
            var items=root.FindAll(TreeScope.Children,Condition.TrueCondition);
            populated=items.Count!=0;
            AutomationElement match=null;
            foreach(AutomationElement e in items)
            {
                var c=e.Current;
                if(c.IsPassword || (c.ControlType!=ControlType.MenuItem && c.ControlType!=ControlType.ListItem) ||
                   !string.Equals((c.Name ?? "").Trim(),title,StringComparison.OrdinalIgnoreCase)) continue;
                if(match!=null) throw new Exception("Duplicate menu labels. Choose explicitly.");
                match=e;
            }
            return match;
        }

        public static object PickMenu(Map a,Func<int,int,bool> stopPoint)
        {
            var host=Window(a);
            int pid=ProcessOf(host),ms=Opt.Num(a,"ms",100,5000,2000);
            var title=Opt.Str(a,"title").Trim();
            Capture.Translate(a);
            CheckPoint(a,host);
            if(Foreground()!=host || Popups(pid).Count>0) throw new Exception("Focus the app and close previous menus first.");
            var click=new Map{{"op","click"},{"x",a["x"]},{"y",a["y"]}};
            Input.Run(click,delegate {
                Session.CheckDesktop();
                if(a.ContainsKey("frame")) Capture.RequireFrame(a);
                if(Foreground()!=host || ProcessOf(host)!=pid) throw new Exception("Application lost focus.");
                CheckPoint(click,host);
            },stopPoint);
            var clock=Stopwatch.StartNew();
            do
            {
                Session.CheckDesktop();
                var popups=Popups(pid);
                if(popups.Count>1) throw new Exception("Ambiguous popup. Inspect the menu.");
                if(popups.Count==1)
                {
                    var popup=popups[0];
                    var root=AutomationElement.FromHandle(popup);
                    bool populated;
                    var item=MenuMatch(root,title,out populated);
                    if(item!=null)
                    {
                        var cur=item.Current;
                        var rect=cur.BoundingRectangle;
                        var role=cur.ControlType;
                        var label=cur.Name;
                        if(!cur.IsEnabled || cur.IsOffscreen || rect.IsEmpty || rect.Width<=0 || rect.Height<=0)
                            throw new Exception("Menu item disabled or offscreen.");
                        var point=new System.Windows.Point(Center(rect.X,rect.Width),Center(rect.Y,rect.Height));
                        var select=new Map{{"op","click"},{"x",(int)point.X},{"y",(int)point.Y}};
                        Action guard=delegate {
                            Session.CheckDesktop();
                            var fg=Foreground();
                            var visible=Popups(pid);
                            if((fg!=host && fg!=popup) || ProcessOf(popup)!=pid || ProcessOf(host)!=pid ||
                                visible.Count!=1 || visible[0]!=popup || !MenuOwner(popup,host,pid))
                                throw new Exception("Popup focus changed.");
                            CheckPoint(select,popup);
                        };
                        Action verify=delegate {
                            guard();
                            bool any;
                            var match=MenuMatch(AutomationElement.FromHandle(popup),title,out any);
                            var hit=AutomationElement.FromPoint(point);
                            if(match==null || !Automation.Compare(item,match) ||
                                hit==null || !Automation.Compare(item,hit) || !hit.Current.IsEnabled ||
                                hit.Current.IsOffscreen || hit.Current.IsPassword || hit.Current.ProcessId!=pid ||
                                hit.Current.BoundingRectangle!=rect || hit.Current.ControlType!=role ||
                                hit.Current.Name!=label || !string.Equals(label.Trim(),title,StringComparison.OrdinalIgnoreCase) ||
                                !Automation.Compare(TreeWalker.ControlViewWalker.GetParent(hit),root))
                                throw new Exception("Menu item changed. Inspect the menu.");
                            guard();
                        };
                        verify();
                        Input.Run(select,guard,stopPoint,verify);
                        var close=Stopwatch.StartNew();
                        while(IsWindowVisible(popup) && close.ElapsedMilliseconds<ms) Session.Pause(16);
                        if(IsWindowVisible(popup)) throw new Exception("Menu stayed open after click. Verify selection.");
                        WaitActive(host,pid,"",ms);
                        return new {picked=title,window=host.ToInt64()};
                    }
                    if(populated && clock.ElapsedMilliseconds>250) break;
                }
                Session.Pause(25);
            } while(clock.ElapsedMilliseconds<ms);
            throw new Exception("No unique visible native menu item with the requested label. The menu may be open. Inspect before acting.");
        }
    }
}
