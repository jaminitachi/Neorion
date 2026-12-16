package global

type Stopper interface{ Stop() error }

var panelServer, feedServer Stopper

func SetPanelServer(s Stopper) { panelServer = s }
func SetFeedServer(s Stopper)  { feedServer = s }
