using System;
using System.Collections.Generic;
using System.Linq;

namespace Slop
{
    // Compare a label with the words of each recognized line. No imaging types,
    // so the rules can be tested without a display or an OCR language.
    internal static class LabelMatch
    {
        internal const int Exact=0,Folded=1,Partial=2;
        internal struct Run { internal int Line,First,Last,Rank; }

        // OCR reads 1, l and I alike, and 0 and O. A lowercase i is not part of
        // that mix-up, so "Fail" never stands in for "Fall".
        static bool Alike(char a,char b)
        {
            return char.ToUpperInvariant(a)==char.ToUpperInvariant(b) ||
                ("1lI".IndexOf(a)>=0 && "1lI".IndexOf(b)>=0) || ("0Oo".IndexOf(a)>=0 && "0Oo".IndexOf(b)>=0);
        }

        // An exact run always wins. Only without one can folded words stand in,
        // and they outrank a longer word that merely contains the text. Runs keep
        // reading order within a rank. Use single spaces between the words of text.
        internal static List<Run> Search(IList<string[]> lines,string text)
        {
            var runs=new List<Run>();
            for(int i=0;i<lines.Count;i++) Plain(lines[i],i,text,runs);
            if(runs.Any(run=>run.Rank==Exact)) return runs.OrderBy(run=>run.Rank).ToList();
            var folded=new List<Run>();
            for(int i=0;i<lines.Count;i++) Fold(lines[i],i,text,folded);
            return folded.Count!=0 ? folded : runs;
        }

        // Every run of words that contains the text, ignoring case.
        static void Plain(string[] names,int index,string text,List<Run> runs)
        {
            string line=string.Join(" ",names);
            if(text.Length==0) return;
            int first=0,start=0,claimedFirst=-1,claimedLast=-1;
            for(int at=0;(at=line.IndexOf(text,at,StringComparison.OrdinalIgnoreCase))>=0;at++)
            {
                // start is the offset of word first within the joined line.
                while(start+names[first].Length<=at) start+=names[first++].Length+1;
                int last=first;
                for(int end=start+names[last].Length;end<at+text.Length;end+=names[last].Length+1) last++;
                // Repeats inside one run, such as "a" in "banana", are one place.
                if(first==claimedFirst && last==claimedLast) continue;
                claimedFirst=first;
                claimedLast=last;
                bool exact=string.Equals(string.Join(" ",names,first,last-first+1),text,StringComparison.OrdinalIgnoreCase);
                runs.Add(new Run {Line=index,First=first,Last=last,Rank=exact ? Exact : Partial});
            }
        }

        // Whole words that spell the text after folding, however OCR spaced them.
        static void Fold(string[] names,int index,string text,List<Run> runs)
        {
            string wanted=string.Concat(text.Where(c=>!char.IsWhiteSpace(c)));
            if(wanted.Length==0) return;
            for(int first=0;first<names.Length;first++)
            {
                int at=0,last=first;
                for(;last<names.Length && at<wanted.Length;last++)
                {
                    string word=names[last];
                    int i=0;
                    while(i<word.Length && at+i<wanted.Length && Alike(word[i],wanted[at+i])) i++;
                    if(i<word.Length) break;
                    at+=i;
                }
                if(at<wanted.Length) continue;
                runs.Add(new Run {Line=index,First=first,Last=last-1,Rank=Folded});
            }
        }
    }
}
