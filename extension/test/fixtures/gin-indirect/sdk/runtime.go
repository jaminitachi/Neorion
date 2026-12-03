// Package sdk stands in for a third-party library: its own go.mod keeps it outside the analyzed module.
package sdk

import "net/http"

type Application struct{ engine http.Handler }

func (a *Application) SetEngine(engine http.Handler) { a.engine = engine }
func (a *Application) GetEngine() http.Handler        { return a.engine }

var Runtime = &Application{}
