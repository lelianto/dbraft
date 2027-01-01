package retention
import("testing";"time")
func TestPlan(t *testing.T){
 n:=time.Now()
 entries:=[]Entry{{Path:"new",Created:n,Verified:true},{Path:"second",Created:n.Add(-time.Hour),Verified:true},{Path:"old",Created:n.Add(-48*time.Hour),Verified:true},{Path:"unknown",Created:n.Add(-72*time.Hour)}}
 p:=Plan(entries,n,24*time.Hour,2)
 if len(p)!=1 || p[0]!="old"{t.Fatal(p)}
 if p=Plan(entries,n,24*time.Hour,1);len(p)!=0{t.Fatal(p)}
}
